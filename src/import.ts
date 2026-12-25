import { randomBytes } from "node:crypto";
import { Effect } from "effect";
import { MONITOR_KINDS, secretUrl, type MonitorType } from "../web/shared/monitor-types";
import { ApiError } from "./api";
import { checkPlan, comparePlan, monitorInput, pageInput, windowInput } from "./import-check";
import { pullCheckmate, parseCheckmateExport, type CheckmateLogin } from "./import-checkmate";
import { parseGatusConfig } from "./import-gatus";
import { isSqlite, parseKumaBackup, parseKumaDb } from "./import-kuma";
import {
    ImportError,
    previewOf,
    type ImportReport,
    type ImportSource,
    type Plan,
} from "./import-plan";
import { storable } from "./logic";
import { dailyStats } from "./schema";
import type { Net } from "./ssrf";
import { createWriteApi, findChannel, findMonitor, message, statusOf, type Call } from "./writes";

export { ImportError, SOURCES } from "./import-plan";
export type { ImportReport, ImportSource, Plan } from "./import-plan";

export const MAX_DB_BYTES = 50 * 1024 * 1024;
export const MAX_TEXT_BYTES = 5 * 1024 * 1024;
const PLAN_TTL_MS = 30 * 60_000;

export interface ImportInput {
    source: ImportSource;
    text?: string;
    bytes?: Uint8Array;
    login?: CheckmateLogin;
}

const decode = (bytes: Uint8Array) => new TextDecoder("utf-8").decode(bytes);

const cleaned = (plan: Plan) =>
    JSON.parse(JSON.stringify(plan), (_, value) =>
        typeof value === "string" ? storable(value) : value,
    ) as Plan;

/** The plan holds only what can be created: the rest is left out with the reason, so the preview says it too. */
export const parseImport = async (input: ImportInput, net: Net): Promise<Plan> =>
    checkPlan(cleaned(await readPlan(input, net)), net);

async function readPlan(input: ImportInput, net: Net): Promise<Plan> {
    const { source } = input;
    if (source === "checkmate" && input.login) return pullCheckmate(net, input.login);
    const size = input.bytes?.byteLength ?? Buffer.byteLength(input.text ?? "");
    if (size === 0) throw new ImportError("Nothing to import: the file is empty.");
    if (source === "uptime-kuma" && input.bytes && isSqlite(input.bytes)) {
        if (size > MAX_DB_BYTES) throw new ImportError("That database is over 50 MB.");
        return parseKumaDb(input.bytes);
    }
    if (size > MAX_TEXT_BYTES) throw new ImportError("That file is over 5 MB.");
    const text = input.text ?? decode(input.bytes!);
    switch (source) {
        case "uptime-kuma":
            return parseKumaBackup(text);
        case "gatus":
            return parseGatusConfig(text);
        case "checkmate":
            return parseCheckmateExport(text);
    }
}

export interface ApplyContext {
    call: Call;
    orgId: string;
}

export function createApplier({ db, baseURL }: { db: any; baseURL: string }) {
    const writes = createWriteApi({ db, baseURL });

    return async function applyImport(plan: Plan, ctx: ApplyContext): Promise<ImportReport> {
        const { call, orgId } = ctx;
        const report: ImportReport = {
            created: { monitors: 0, channels: 0, pages: 0, windows: 0 },
            skipped: plan.skipped.map((s) => ({ kind: s.kind, name: s.name, reason: s.reason })),
            errors: [],
            warnings: [...plan.warnings],
            pushUrls: [],
            domains: [],
        };
        const fail = (kind: string, name: string, cause: unknown) =>
            report.errors.push({ kind, name, error: message(cause) });

        const channelIds = new Map<string, string>();
        for (const c of plan.channels) {
            try {
                const same = await findChannel(db, orgId, c.kind, c.config);
                if (same) {
                    channelIds.set(c.ref, same.id);
                    report.skipped.push({
                        kind: "channel",
                        name: c.name,
                        reason: "a channel with the same settings is already there",
                    });
                    continue;
                }
                const made = await writes.channel.create(call, {
                    name: c.name,
                    kind: c.kind,
                    config: c.config,
                    sendOnRecovery: c.sendOnRecovery,
                });
                channelIds.set(c.ref, made.id);
                report.created.channels++;
            } catch (cause) {
                fail("channel", c.name, cause);
            }
        }

        const monitorIds = new Map<string, string>();
        const fresh = new Set<string>();
        const made = new Set<string>();
        for (const m of plan.monitors) {
            const name = m.spec.name ?? "Monitor";
            try {
                const fields: Record<string, unknown> = monitorInput(m);
                const existing = await findMonitor(db, orgId, fields);
                const type = (fields.type ?? "http") as MonitorType;
                // Two monitors of one file may watch the same target, each in its own way.
                if (
                    existing &&
                    !made.has(existing.id) &&
                    MONITOR_KINDS[type].address !== "secret"
                ) {
                    monitorIds.set(m.ref, existing.id);
                    report.skipped.push({
                        kind: "monitor",
                        name,
                        reason: "a monitor for the same target is already there",
                    });
                    continue;
                }
                const linked = m.channelRefs
                    .map((ref) => channelIds.get(ref))
                    .filter((id): id is string => id !== undefined);
                const created = await call("monitor.create", {
                    ...fields,
                    ...(linked.length ? { channelIds: [...new Set(linked)] } : {}),
                });
                monitorIds.set(m.ref, created.id);
                made.add(created.id);
                fresh.add(m.ref);
                report.created.monitors++;
                const address = created.pushToken
                    ? secretUrl(baseURL, type, created.pushToken)
                    : null;
                if (address) report.pushUrls.push({ name, url: address });
            } catch (cause) {
                fail("monitor", name, cause);
            }
        }

        const idsOf = (refs: readonly string[]) => [
            ...new Set(refs.flatMap((ref) => monitorIds.get(ref) ?? [])),
        ];
        for (const p of plan.statusPages) {
            try {
                const data = pageInput(p, idsOf);
                let made;
                try {
                    made = await writes.pages.create(call, { ...data, slug: p.slug });
                } catch (cause) {
                    if (p.slug === undefined || statusOf(cause) !== 409) throw cause;
                    made = await writes.pages.create(call, data);
                    report.warnings.push(
                        `${p.title}: the address /status/${p.slug} is taken, so the page is at /status/${made.slug}.`,
                    );
                }
                report.created.pages++;
                if (p.domain) {
                    const set = await call("setPageDomain", {
                        id: made.id,
                        domain: p.domain,
                    }).catch(() => null);
                    if (set?.domain)
                        report.domains.push({
                            page: p.title,
                            domain: set.domain,
                            record: `_wakebird.${set.domain}`,
                            value: set.token,
                        });
                    else
                        report.warnings.push(
                            `${p.title}: the domain ${p.domain} could not be set. Add it again on the status page.`,
                        );
                }
            } catch (cause) {
                fail("page", p.title, cause);
            }
        }

        for (const w of plan.maintenance) {
            try {
                const ids = idsOf(w.monitorRefs);
                if (ids.length === 0) {
                    report.skipped.push({
                        kind: "window",
                        name: w.title,
                        reason: "none of its monitors were imported",
                    });
                    continue;
                }
                await call("maintenance.create", windowInput(w, ids));
                report.created.windows++;
            } catch (cause) {
                fail("window", w.title, cause);
            }
        }

        const days = plan.history
            .filter((d) => fresh.has(d.monitorRef))
            .map((d) => {
                const id = monitorIds.get(d.monitorRef)!;
                return {
                    id: `${id}:${d.day}`,
                    monitorId: id,
                    day: d.day,
                    total: d.total,
                    up: Math.min(d.up, d.total),
                    latencySum: Math.min(d.latencySum, 2_000_000_000),
                };
            });
        for (let i = 0; i < days.length; i += 500)
            try {
                await db
                    .insert(dailyStats)
                    .values(days.slice(i, i + 500))
                    .onConflictDoNothing();
            } catch (cause) {
                fail("history", "daily figures", cause);
                break;
            }
        return report;
    };
}

export interface PlanStore {
    get(key: string): Effect.Effect<string | null, unknown>;
    put(key: string, value: string, ttlMs: number): Effect.Effect<void, unknown>;
    delete(key: string): Effect.Effect<void, unknown>;
}

export function createImporter({
    db,
    net,
    baseURL,
    store,
}: {
    db: any;
    net: Net;
    baseURL: string;
    store: PlanStore;
}) {
    const apply = createApplier({ db, baseURL });
    const key = (orgId: string, token: string) => `import:${orgId}:${token}`;
    const parse = async (orgId: string, input: ImportInput) =>
        comparePlan(db, orgId, await parseImport(input, net));
    return {
        parse,
        apply,
        preview: async (orgId: string, input: ImportInput) => {
            const plan = await parse(orgId, input);
            const token = randomBytes(24).toString("base64url");
            await Effect.runPromise(
                store.put(key(orgId, token), JSON.stringify(plan), PLAN_TTL_MS),
            );
            return { token, ...previewOf(plan) };
        },
        confirm: async (ctx: ApplyContext, token: string) => {
            const kept = await Effect.runPromise(store.get(key(ctx.orgId, token)));
            if (!kept)
                throw new ApiError(
                    404,
                    "not_found",
                    "That preview has expired. Upload the file again.",
                );
            await Effect.runPromise(store.delete(key(ctx.orgId, token)));
            return apply(JSON.parse(kept) as Plan, ctx);
        },
    };
}
export type Importer = ReturnType<typeof createImporter>;
