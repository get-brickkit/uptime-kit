import { randomBytes } from "node:crypto";
import { Effect } from "effect";
import { MIN_INTERVAL_SEC } from "./logic";
import { ApiError } from "./api";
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
import { dailyStats } from "./schema";
import type { Net } from "./ssrf";
import {
    createWriteApi,
    findChannel,
    findMonitor,
    message,
    monitorFields,
    statusOf,
    type Call,
} from "./writes";

export { ImportError, SOURCES } from "./import-plan";
export type { ImportReport, ImportSource, Plan } from "./import-plan";

/** The most a kuma.db may weigh, and any other upload or pasted text. */
export const MAX_DB_BYTES = 50 * 1024 * 1024;
export const MAX_TEXT_BYTES = 5 * 1024 * 1024;
/** How long a parsed file waits for the person to agree. */
const PLAN_TTL_MS = 30 * 60_000;

export interface ImportInput {
    source: ImportSource;
    /** A backup JSON, a config.yaml or an export JSON. */
    text?: string;
    /** The same as bytes, or a kuma.db. */
    bytes?: Uint8Array;
    /** Checkmate only: read it from a running server instead. */
    login?: CheckmateLogin;
}

const decode = (bytes: Uint8Array) => new TextDecoder("utf-8").decode(bytes);

/** What a file or text from one of the three tools holds, as a plan. Throws `ImportError` with a sentence when it is not theirs. */
export async function parseImport(input: ImportInput, net: Net): Promise<Plan> {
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

const INTERVAL_NOTE = (min: number) =>
    `Some monitors checked more often than every ${min} seconds. They were slowed to that.`;

/**
 * Creates what a plan holds through the same calls the agent tools use, so the interval floor, the public-address checks and the
 * own-id checks apply. One failing item is reported and the rest go on. Monitors already there (same target) are kept
 * and used for the channels, pages and windows that point at them.
 */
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
        /** Monitors made now: only these get history, so a monitor that was already there keeps its own. */
        const fresh = new Set<string>();
        let slowed = false;
        for (const m of plan.monitors) {
            const name = m.spec.name ?? "Monitor";
            try {
                const fields = monitorFields(m.spec);
                const existing = await findMonitor(db, orgId, fields);
                if (existing && fields.type !== "push") {
                    monitorIds.set(m.ref, existing.id);
                    report.skipped.push({
                        kind: "monitor",
                        name,
                        reason: "a monitor for the same target is already there",
                    });
                    continue;
                }
                const wanted = (fields.intervalSec as number | undefined) ?? 60;
                if (wanted < MIN_INTERVAL_SEC) slowed = true;
                const linked = m.channelRefs
                    .map((ref) => channelIds.get(ref))
                    .filter((id): id is string => id !== undefined);
                const made = await call("monitor.create", {
                    ...fields,
                    intervalSec: Math.max(wanted, MIN_INTERVAL_SEC),
                    ...(m.paused ? { paused: true } : {}),
                    ...(linked.length ? { channelIds: [...new Set(linked)] } : {}),
                });
                monitorIds.set(m.ref, made.id);
                fresh.add(m.ref);
                report.created.monitors++;
                if (made.pushToken)
                    report.pushUrls.push({
                        name,
                        url: `${baseURL.replace(/\/$/, "")}/api/push/${made.pushToken}`,
                    });
            } catch (cause) {
                fail("monitor", name, cause);
            }
        }
        if (slowed) report.warnings.push(INTERVAL_NOTE(MIN_INTERVAL_SEC));

        for (const p of plan.statusPages) {
            try {
                const groups = p.groups
                    .map((g) => ({
                        name: g.name,
                        monitorIds: [
                            ...new Set(
                                g.monitorRefs
                                    .map((r) => monitorIds.get(r))
                                    .filter((id): id is string => id !== undefined),
                            ),
                        ],
                    }))
                    .filter((g) => g.monitorIds.length > 0);
                const data = {
                    title: p.title,
                    description: p.description ?? "",
                    groups,
                    ...(p.theme ? { theme: p.theme } : {}),
                    ...(p.footer ? { footer: p.footer } : {}),
                    ...(p.customCss ? { customCss: p.customCss } : {}),
                    ...(p.noindex ? { noindex: true } : {}),
                    ...(p.logoUrl ? { logoUrl: p.logoUrl } : {}),
                };
                let made;
                try {
                    made = await writes.pages.create(call, { ...data, slug: p.slug });
                } catch (cause) {
                    // The address is somebody's: take one from the title, with a suffix if it is taken too.
                    if (p.slug === undefined || statusOf(cause) !== 409) throw cause;
                    made = await writes.pages.create(call, data);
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
                            record: `_uptime-kit.${set.domain}`,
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
                const ids = [
                    ...new Set(
                        w.monitorRefs
                            .map((r) => monitorIds.get(r))
                            .filter((id): id is string => id !== undefined),
                    ),
                ];
                if (ids.length === 0) {
                    report.skipped.push({
                        kind: "window",
                        name: w.title,
                        reason: "none of its monitors were imported",
                    });
                    continue;
                }
                const { monitorRefs: _refs, ...rest } = w;
                await call("maintenance.create", {
                    ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)),
                    monitorIds: ids,
                });
                report.created.windows++;
            } catch (cause) {
                fail("window", w.title, cause);
            }
        }

        // History goes straight into the daily figures of the monitors made now.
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

/** Parsed plans wait here, by an unguessable token, until the person who made them agrees. */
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
    return {
        parse: (input: ImportInput) => parseImport(input, net),
        apply,
        /** Parses, keeps the plan for the person's confirmation and answers with what is in it. */
        preview: async (orgId: string, input: ImportInput) => {
            const plan = await parseImport(input, net);
            const token = randomBytes(24).toString("base64url");
            await Effect.runPromise(
                store.put(key(orgId, token), JSON.stringify(plan), PLAN_TTL_MS),
            );
            return { token, ...previewOf(plan) };
        },
        /** Applies the plan a preview kept. One use only. */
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
