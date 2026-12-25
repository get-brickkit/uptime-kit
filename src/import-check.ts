import { Schema } from "effect";
import { eq } from "drizzle-orm";
import { windowProblem, type Window } from "../web/shared/maintenance";
import { MIN_INTERVAL_SEC } from "../web/shared/logic";
import { MONITOR_KINDS, type MonitorType } from "../web/shared/monitor-types";
import { ApiError } from "./api";
import {
    counted,
    type Plan,
    type PlanMonitor,
    type PlanPage,
    type PlanWindow,
} from "./import-plan";
import { monitors, statusPages } from "./schema";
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
    url: "address",
    host: "host name",
    acceptedStatus: "list of accepted status codes",
    dnsServer: "resolver",
    monitorIds: "list of monitors",
    groups: "list of groups and monitors",
    slug: "address",
    durationMin: "duration",
    startsAt: "start",
    endsAt: "end",
    monthDays: "list of days",
    weekdays: "list of weekdays",
};

/** Checks the input with the schema of the action itself. Only the name of the field is told: its value may be a secret. */
const schemaProblem = (action: { config: { input?: unknown } }, input: unknown) => {
    const schema = Schema.toStandardSchemaV1(action.config.input as Schema.Decoder<unknown>);
    const result = schema["~standard"].validate(input);
    if (result instanceof Promise || !result.issues) return null;
    const step = result.issues[0]?.path?.[0];
    const field = String(typeof step === "object" ? step.key : (step ?? ""));
    return `its ${LABELS[field] ?? (field || "settings")} is too long, or not one Wakebird can use`;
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

/** Wakebird shows a window, with its title and times, on every page that has one of its monitors. */
const newlyPublic = (titles: readonly string[]) =>
    `it would show on the status page ${titles.join(", ")}, where it was not public`;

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
                ? "none of its monitors can be imported"
                : schemaProblem(statusPage.create, input),
            page,
        );
    });
    const windows = plan.maintenance.flatMap((w) => {
        const window = { ...w, monitorRefs: inPlan(w.monitorRefs) };
        const input = windowInput(window, window.monitorRefs);
        const exposed = pages
            .filter(
                (p) =>
                    !(w.shownOn ?? []).includes(p.slug ?? "") &&
                    p.groups.some((g) => g.monitorRefs.some((r) => window.monitorRefs.includes(r))),
            )
            .map((p) => p.title);
        return keep(
            "window",
            w.title,
            window.monitorRefs.length === 0
                ? "none of its monitors can be imported"
                : (schemaProblem(maintenanceResource.create, input) ??
                      windowProblem(input as unknown as Window) ??
                      (exposed.length > 0 ? newlyPublic(exposed) : null)),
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

/** What only the team's own data can tell: which monitors are there already, and where a window would show. */
export async function comparePlan(db: any, orgId: string, plan: Plan): Promise<Plan> {
    const rows: (typeof monitors.$inferSelect)[] = await db
        .select({
            id: monitors.id,
            type: monitors.type,
            url: monitors.url,
            host: monitors.host,
            port: monitors.port,
        })
        .from(monitors)
        .where(eq(monitors.orgId, orgId));
    // Every monitor with the target counts: the import may link to any of them.
    const idsOf = Map.groupBy(rows, targetKey);
    const existing = new Map<string, string[]>();
    for (const m of plan.monitors) {
        const fields = monitorFields(m.spec);
        if (MONITOR_KINDS[(fields.type ?? "http") as MonitorType].address === "secret") continue;
        const found = idsOf.get(targetKey(fields));
        if (found)
            existing.set(
                m.ref,
                found.map((row) => row.id),
            );
    }
    if (existing.size === 0) return plan;

    const pages: { title: string; slug: string; groups: { monitorIds: string[] }[] }[] = await db
        .select({ title: statusPages.title, slug: statusPages.slug, groups: statusPages.groups })
        .from(statusPages)
        .where(eq(statusPages.orgId, orgId));
    const existingIds = (refs: readonly string[]) => refs.flatMap((ref) => existing.get(ref) ?? []);
    const planned = plan.statusPages.map((p) => ({
        title: p.title,
        slug: p.slug ?? "",
        groups: p.groups.map((g) => ({ monitorIds: existingIds(g.monitorRefs) })),
    }));
    const skipped = [...plan.skipped];
    const maintenance = plan.maintenance.filter((w) => {
        const ids = new Set(existingIds(w.monitorRefs));
        const exposed = [...pages, ...planned].filter(
            (p) =>
                !(w.shownOn ?? []).includes(p.slug) &&
                p.groups.some((g) => g.monitorIds.some((id) => ids.has(id))),
        );
        if (exposed.length === 0) return true;
        const reason = newlyPublic([...new Set(exposed.map((p) => p.title))]);
        skipped.push({ kind: "window", name: w.title, reason });
        return false;
    });
    const fresh = plan.monitors.filter((m) => !existing.has(m.ref));
    const names = counted(fresh.map((m) => m.spec.name ?? "Monitor")) || "none";
    const kept =
        existing.size === 1
            ? "1 of these monitors is already there and is kept."
            : `${existing.size} of these monitors are already there and are kept.`;
    return {
        ...plan,
        maintenance,
        skipped,
        warnings: [
            `${kept} New: ${names}. Push monitors, status pages and maintenance windows are always created again, so delete the copies you do not need.`,
            // A monitor that is kept has its own channels.
            ...plan.warnings.flatMap((w) =>
                w === silentNote(plan.monitors, plan.channels)
                    ? (silentNote(fresh, plan.channels) ?? [])
                    : [w],
            ),
        ],
    };
}
