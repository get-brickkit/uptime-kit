import { Schema } from "effect";
import { eq } from "drizzle-orm";
import { currentOrNext, windowProblem, type Window } from "../web/shared/maintenance";
import { MIN_INTERVAL_SEC } from "../web/shared/logic";
import { MONITOR_KINDS, type MonitorType } from "../web/shared/monitor-types";
import { ApiError } from "./api";
import {
    counted,
    isObject,
    SWITCHED_OFF,
    type Plan,
    type PlanMonitor,
    type PlanPage,
    type PlanWindow,
} from "./import-plan";
import { maintenance, monitors, statusPages } from "./schema";
import { channel, channelConfig } from "./services/uptime/resources/channel/channel.resource";
import { maintenanceResource } from "./services/uptime/resources/maintenance/maintenance.resource";
import { monitor, monitorProblem } from "./services/uptime/resources/monitor/monitor.resource";
import { statusPage } from "./services/uptime/resources/status-page/status-page.resource";
import type { Net } from "./ssrf";
import { monitorFields } from "./writes";

/** What creating gets. The preview checks the same, so that it promises nothing that is refused later. */
export const monitorInput = (m: PlanMonitor) => {
    const fields = monitorFields(m.spec);
    return {
        ...fields,
        intervalSec: Math.max((fields.intervalSec as number | undefined) ?? 60, MIN_INTERVAL_SEC),
        ...(m.paused ? { paused: true } : {}),
    };
};
export const pageInput = (p: PlanPage, idsOf: (refs: readonly string[]) => string[]) => ({
    title: p.title,
    description: p.description ?? "",
    groups: p.groups
        .map((g) => ({ name: g.name, monitorIds: idsOf(g.monitorRefs) }))
        .filter((g) => g.monitorIds.length > 0),
    ...(p.theme ? { theme: p.theme } : {}),
    ...(p.footer ? { footer: p.footer } : {}),
    ...(p.customCss ? { customCss: p.customCss } : {}),
    ...(p.noindex ? { noindex: true } : {}),
    ...(p.logoUrl ? { logoUrl: p.logoUrl } : {}),
});
export const windowInput = (
    { monitorRefs: _refs, shownOn: _pages, ...rest }: PlanWindow,
    monitorIds: string[],
) => ({
    ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)),
    monitorIds,
});

const LABELS: Record<string, string> = {
    name: "name",
    title: "title",
    url: "address",
    host: "host name",
    port: "port",
    slug: "address",
    config: "settings",
    intervalSec: "time between checks",
    retries: "number of retries",
    retryIntervalSec: "time between retries",
    timeoutMs: "timeout",
    resendMinutes: "time between reminders",
    acceptedStatus: "list of accepted status codes",
    method: "request method",
    headers: "headers",
    body: "request body",
    keyword: "keyword",
    jsonPath: "JSON path",
    jsonExpected: "expected value",
    dnsServer: "resolver",
    description: "description",
    tags: "tags",
    group: "group name",
    groups: "groups",
    footer: "footer",
    customCss: "custom CSS",
    startsAt: "start",
    endsAt: "end",
    startTime: "start time",
    durationMin: "duration",
    timezone: "time zone",
    monthDays: "days of the month",
    weekdays: "weekdays",
    activeFrom: "first day",
    activeUntil: "last day",
};

/** Checks the input with the schema of the action itself. Only the name of the field is told: its value may be a secret. */
const schemaProblem = (action: { config: { input?: unknown } }, input: unknown) => {
    const schema = Schema.toStandardSchemaV1(action.config.input as Schema.Decoder<unknown>);
    const result = schema["~standard"].validate(input);
    if (result instanceof Promise || !result.issues) return null;
    const path = (result.issues[0]?.path ?? []).map((step) =>
        String(typeof step === "object" ? step.key : step),
    );
    // The one limit of a list of monitors.
    if (path.at(-1) === "monitorIds")
        return `${path[0] === "groups" ? "one of its groups" : "it"} has more than 100 monitors`;
    if (path.length === 1 && path[0] === "groups") return "it has more than 50 groups";
    if (path[0] === "acceptedStatus") return "its list of accepted status codes is too long";
    const label = LABELS[path[0] ?? ""];
    if (!label) return "one of its settings is not one that Wakebird can use";
    const value = isObject(input) ? input[path[0]!] : undefined;
    return typeof value === "string" && value.length > 40
        ? `its ${label} is too long`
        : `its ${label} is not one that Wakebird can use`;
};

const PUBLIC = "1.1.1.1";
/** A name is not looked up for a preview. One that leads to a private address is refused by the import itself. */
const withoutLookups = (net: Net): Net => ({
    resolve: async () => [PUBLIC],
    allowed: (address) => address === PUBLIC || net.allowed(address),
});

async function problemOf(net: Net, m: PlanMonitor): Promise<string | null> {
    try {
        const input = monitorInput(m);
        return (
            schemaProblem(monitor.create, input) ??
            (await monitorProblem(net, {
                type: "http",
                url: "",
                host: "",
                port: 0,
                ...input,
            } as Parameters<typeof monitorProblem>[1]))
        );
    } catch (cause) {
        if (!(cause instanceof ApiError)) throw cause;
        return "its address is missing, or not one Wakebird can check";
    }
}

const NO_MONITORS = "none of its monitors can be imported";

type Shown = { title: string; ids: ReadonlySet<string>; showed: (w: PlanWindow) => boolean };
/** Wakebird shows a window, with its title and times, on every page that has one of its monitors. */
const exposureOf = (pages: readonly Shown[]) => {
    const pagesOf = new Map<string, Shown[]>();
    for (const p of pages)
        for (const id of p.ids) {
            const list = pagesOf.get(id);
            if (list) list.push(p);
            else pagesOf.set(id, [p]);
        }
    return (w: PlanWindow, ids: readonly string[]): string | null => {
        // One that has ended is never shown. One that is switched off would be, as soon as somebody switches it on.
        const whenOn = { ...windowInput(w, [...ids]), active: true } as unknown as Window;
        if (currentOrNext(whenOn, Date.now()) === null) return null;
        const titles = new Set<string>();
        for (const id of ids)
            for (const p of pagesOf.get(id) ?? []) {
                if (!p.showed(w)) titles.add(p.title);
                if (titles.size > 5) break;
            }
        return titles.size === 0
            ? null
            : `${w.active ? "it" : `${SWITCHED_OFF}, and when on it`} would show on the status page ${[...titles].slice(0, 5).join(", ")}, where it was not public`;
    };
};
const refsOf = (p: PlanPage) => p.groups.flatMap((g) => g.monitorRefs);
const showedOn = (p: PlanPage) => (w: PlanWindow) =>
    p.ref !== undefined && (w.shownOn ?? []).includes(p.ref);

/** A window that did nothing for the monitors of the plan before either. */
const isMissed = (reason: string) => reason !== NO_MONITORS && !reason.startsWith(SWITCHED_OFF);

const silentNote = (list: readonly PlanMonitor[], channels: Plan["channels"]) => {
    const refs = new Set(channels.map((c) => c.ref));
    const silent = list.filter(
        (m) => m.channelRefs.length > 0 && !m.channelRefs.some((ref) => refs.has(ref)),
    );
    return silent.length === 0
        ? null
        : `None of their notification channels can be imported, so these monitors alert nobody until you add one: ${counted(silent.map((m) => m.spec.name ?? "Monitor"))}`;
};

/** Moves everything that creating would refuse, or would make public, to what is left out. */
export async function checkPlan(plan: Plan, realNet: Net): Promise<Plan> {
    const net = withoutLookups(realNet);
    const skipped = [...plan.skipped];
    const keep = <A>(
        kind: Plan["skipped"][number]["kind"],
        name: string,
        problem: string | null,
        item: A,
    ) => {
        if (problem === null) return [item];
        skipped.push({ kind, name, reason: problem });
        return [];
    };

    const channels = [];
    for (const c of plan.channels) {
        const made = await channelConfig(net, c.kind, c.config);
        const { name, kind, config, sendOnRecovery } = c;
        const problem =
            made.problem ?? schemaProblem(channel.create, { name, kind, config, sendOnRecovery });
        channels.push(...keep("channel", name, problem, c));
    }
    const checked: PlanMonitor[] = [];
    for (const m of plan.monitors)
        checked.push(...keep("monitor", m.spec.name ?? "Monitor", await problemOf(net, m), m));

    const known = new Set(checked.map((m) => m.ref));
    const inPlan = (refs: readonly string[]) => refs.filter((ref) => known.has(ref));
    const pages = plan.statusPages.flatMap((p) => {
        const groups = p.groups
            .map((g) => ({ ...g, monitorRefs: inPlan(g.monitorRefs) }))
            .filter((g) => g.monitorRefs.length > 0);
        const page = { ...p, groups };
        const input = { ...pageInput(page, (refs) => [...refs]), slug: p.slug ?? "status" };
        return keep(
            "page",
            p.title,
            p.groups.length > 0 && groups.length === 0
                ? NO_MONITORS
                : schemaProblem(statusPage.create, input),
            page,
        );
    });
    const exposure = exposureOf(
        pages.map((p) => ({ title: p.title, ids: new Set(refsOf(p)), showed: showedOn(p) })),
    );
    const windows = plan.maintenance.flatMap((w) => {
        const window = { ...w, monitorRefs: inPlan(w.monitorRefs) };
        const input = windowInput(window, window.monitorRefs);
        return keep(
            "window",
            w.title,
            window.monitorRefs.length === 0
                ? NO_MONITORS
                : (schemaProblem(maintenanceResource.create, input) ??
                      windowProblem(input as unknown as Window) ??
                      exposure(w, window.monitorRefs)),
            window,
        );
    });

    const silent = silentNote(checked, channels);
    return {
        ...plan,
        channels,
        monitors: checked,
        statusPages: pages,
        maintenance: windows,
        history: plan.history.filter((d) => known.has(d.monitorRef)),
        warnings: silent ? [silent, ...plan.warnings] : plan.warnings,
        skipped,
    };
}

const targetKey = (fields: Record<string, unknown>) =>
    JSON.stringify([fields.type, fields.url ?? "", fields.host ?? "", fields.port ?? 0]);

type Existing = { id: string; name: string };
/**
 * The monitors that are there already, by the ref of the plan. Of several with the same target, the one with the same
 * name is taken, and one that no other entry has taken.
 */
export async function existingMonitors(
    db: any,
    orgId: string,
    plan: Plan,
): Promise<Map<string, Existing>> {
    const rows: (Existing & Record<string, unknown>)[] = await db
        .select({
            id: monitors.id,
            name: monitors.name,
            type: monitors.type,
            url: monitors.url,
            host: monitors.host,
            port: monitors.port,
        })
        .from(monitors)
        .where(eq(monitors.orgId, orgId));
    const byTarget = Map.groupBy(rows, targetKey);
    const byName = Map.groupBy(rows, (row) => `${row.name}\n${targetKey(row)}`);
    const found = new Map<string, Existing>();
    for (const m of plan.monitors) {
        const fields = monitorInput(m) as Record<string, unknown>;
        if (MONITOR_KINDS[(fields.type ?? "http") as MonitorType].address === "secret") continue;
        const same = byName.get(`${String(fields.name)}\n${targetKey(fields)}`);
        // The last one is left for every further entry of the same name.
        const row =
            (same && same.length > 1 ? same.pop() : same?.[0]) ??
            byTarget.get(targetKey(fields))?.[0];
        if (row) found.set(m.ref, row);
    }
    return found;
}

const ALERTS_DURING =
    "Your monitors will alert during this maintenance. Add the window yourself if visitors may see its title, or pause the monitors for that time";

/** What only the team's own data can tell: which monitors are there already, and what visitors would newly see. */
export async function comparePlan(db: any, orgId: string, plan: Plan): Promise<Plan> {
    const existing = await existingMonitors(db, orgId, plan);
    const skipped = [...plan.skipped];
    const notes: string[] = [];
    let { statusPages: pages, maintenance: windows, warnings } = plan;
    if (existing.size > 0) {
        const now = Date.now();
        const nameOf = new Map(plan.monitors.map((m) => [m.ref, m.spec.name ?? "Monitor"]));
        const idOf = (ref: string) => existing.get(ref)?.id ?? ref;
        const running: (typeof maintenance.$inferSelect)[] = (
            await db.select().from(maintenance).where(eq(maintenance.orgId, orgId))
        ).filter((w: Window) => currentOrNext(w, now) !== null);
        const windowsOf = new Map<string, Set<string>>();
        for (const w of running)
            for (const id of w.monitorIds)
                windowsOf.set(id, (windowsOf.get(id) ?? new Set()).add(w.title));

        const shownThere = new Map<string, Set<string>>();
        for (const w of plan.maintenance)
            for (const ref of w.shownOn ?? [])
                shownThere.set(ref, (shownThere.get(ref) ?? new Set()).add(w.title));
        pages = pages.flatMap((p) => {
            const known = shownThere.get(p.ref ?? "");
            const isFit = (ref: string) => {
                const row = existing.get(ref);
                if (!row) return true;
                const name = nameOf.get(ref)!;
                const isOther = row.name !== name.slice(0, 100);
                const titles = [...(windowsOf.get(row.id) ?? [])];
                if (!isOther && titles.every((title) => known?.has(title))) return true;
                skipped.push({
                    kind: "line",
                    name: `${name} (${p.title})`,
                    reason: isOther
                        ? "visitors would see the name of another monitor, which is already there"
                        : "visitors would see maintenance of the monitor that is already there",
                });
                return false;
            };
            const groups = p.groups
                .map((g) => ({ ...g, monitorRefs: g.monitorRefs.filter(isFit) }))
                .filter((g) => g.monitorRefs.length > 0);
            if (groups.length > 0 || p.groups.length === 0) return [{ ...p, groups }];
            skipped.push({ kind: "page", name: p.title, reason: "none of its lines can be shown" });
            return [];
        });

        const there: { title: string; slug: string; groups: { monitorIds: string[] }[] }[] =
            await db
                .select({
                    title: statusPages.title,
                    slug: statusPages.slug,
                    groups: statusPages.groups,
                })
                .from(statusPages)
                .where(eq(statusPages.orgId, orgId));
        const exposure = exposureOf([
            ...pages.map((p) => ({
                title: p.title,
                ids: new Set(refsOf(p).map(idOf)),
                showed: showedOn(p),
            })),
            ...there.map((row) => {
                // Only the page that an earlier import made from the same page of the file.
                const twin = plan.statusPages.find(
                    (p) => p.slug === row.slug && p.title === row.title,
                );
                return {
                    title: row.title,
                    ids: new Set(row.groups.flatMap((g) => g.monitorIds)),
                    showed: twin ? showedOn(twin) : () => false,
                };
            }),
        ]);
        windows = windows.filter((w) => {
            const reason = exposure(w, w.monitorRefs.map(idOf));
            if (reason) skipped.push({ kind: "window", name: w.title, reason });
            return !reason;
        });

        const fresh = plan.monitors.filter((m) => !existing.has(m.ref));
        const names = counted(fresh.map((m) => m.spec.name ?? "Monitor")) || "none";
        const kept =
            existing.size === 1
                ? "1 of these monitors is already there and is kept."
                : `${existing.size} of these monitors are already there and are kept.`;
        notes.push(
            `${kept} New: ${names}. Push monitors, status pages and maintenance windows are always created again, so delete the copies you do not need.`,
        );
        // A monitor that is kept has its own channels.
        const before = silentNote(plan.monitors, plan.channels);
        const after = silentNote(fresh, plan.channels);
        warnings = warnings.flatMap((w) => (w === before ? (after ?? []) : [w]));
    }
    const missed = skipped.filter((s) => s.kind === "window" && isMissed(s.reason));
    if (missed.length > 0) notes.push(`${ALERTS_DURING}: ${counted(missed.map((s) => s.name))}`);
    return {
        ...plan,
        statusPages: pages,
        maintenance: windows,
        skipped,
        warnings: [...notes, ...warnings],
    };
}
