import {
    and,
    asc,
    count,
    desc,
    eq,
    getTableColumns,
    gte,
    inArray,
    isNotNull,
    isNull,
    like,
    not,
    or,
    sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Effect, Schema } from "effect";
import { isLocated } from "../web/shared/locations";
import { currentOrNext, transitions } from "../web/shared/maintenance";
import { meanLatency, meanTiming, Timing, timingOf } from "../web/shared/timing";
import { DAY_MS, inMaintenance, lastDays, targetOf, uptimePct, type Window } from "./logic";
import { safeCss, type FeedItem } from "./pages";
import { locationsOf, onlineIds, unchecked, type LocationView } from "./rounds";
import { isUnreadable, UNREADABLE } from "../web/shared/status-page";
import { MONITOR_KINDS, MONITOR_TYPES, type MonitorType } from "../web/shared/monitor-types";
import { lookSettings } from "../web/shared/designs";
import {
    checks,
    dailyStats,
    incidents,
    locationChecks,
    maintenance,
    monitors,
    statusPages,
    statusPosts,
    statusSubscribers,
} from "./schema";

const Num = Schema.NullOr(Schema.Number);

export const HEARTBEATS = 50;

export const Heartbeat = Schema.Struct({
    ok: Schema.Boolean,
    latencyMs: Schema.Number,
    at: Schema.Number,
    maintenance: Schema.Boolean,
});

export const MonitorView = Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    type: Schema.Literals(MONITOR_TYPES),
    target: Schema.String,
    host: Schema.String,
    port: Schema.Number,
    intervalSec: Schema.Number,
    timeoutMs: Schema.Number,
    acceptedStatus: Schema.String,
    method: Schema.String,
    headerNames: Schema.Array(Schema.String),
    body: Schema.String,
    ignoreTls: Schema.Boolean,
    followRedirects: Schema.Boolean,
    invert: Schema.Boolean,
    maxResponseMs: Schema.Number,
    jsonPath: Schema.String,
    jsonOp: Schema.String,
    jsonExpected: Schema.String,
    dnsType: Schema.String,
    dnsServer: Schema.String,
    pushToken: Schema.String,
    matchers: Schema.String,
    alertExpiryHours: Schema.Number,
    components: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
    degradedIsDown: Schema.Boolean,
    alertLastCallAt: Num,
    badgeToken: Schema.String,
    retryIntervalSec: Schema.Number,
    resendMinutes: Schema.Number,
    description: Schema.String,
    tags: Schema.Array(Schema.Struct({ name: Schema.String, color: Schema.String })),
    group: Schema.String,
    keyword: Schema.String,
    keywordMode: Schema.String,
    certWarnDays: Schema.Number,
    channelIds: Schema.Array(Schema.String),
    /** Empty: the server alone. */
    locationIds: Schema.Array(Schema.String),
    locationRule: Schema.String,
    /** Nothing checks it: its state is the last one seen. */
    unchecked: Schema.Boolean,
    /** Too few locations answered the last round to decide, so its state is the one before. */
    undecided: Schema.Boolean,
    paused: Schema.Boolean,
    state: Schema.String,
    failures: Schema.Number,
    retries: Schema.Number,
    maintenance: Schema.Boolean,
    downSince: Num,
    last: Schema.NullOr(
        Schema.Struct({
            ok: Schema.Boolean,
            status: Num,
            latencyMs: Schema.Number,
            certDaysLeft: Num,
            error: Schema.NullOr(Schema.String),
            at: Schema.Number,
            timing: Schema.NullOr(Timing),
        }),
    ),
    heartbeats: Schema.Array(Heartbeat),
    uptime24h: Num,
    uptime30d: Num,
    avgLatencyMs: Num,
});

export const Overview = Schema.Struct({
    now: Schema.Number,
    monitors: Schema.Array(MonitorView),
});

const Series = Schema.Array(
    Schema.Struct({
        t: Schema.Number,
        latencyMs: Num,
        down: Schema.Boolean,
        timing: Schema.NullOr(Timing),
    }),
);

export const Detail = Schema.Struct({
    series: Series,
    /** What each location saw on its own, for a monitor checked from more than the server. */
    locations: Schema.Array(
        Schema.Struct({
            id: Schema.String,
            name: Schema.String,
            status: Schema.String,
            series: Series,
            timing: Schema.NullOr(Timing),
            avgTimingOf: Schema.NullOr(Schema.Literals(["successful", "failed"])),
            recent: Schema.Array(Heartbeat),
            last: Schema.NullOr(
                Schema.Struct({
                    ok: Schema.Boolean,
                    latencyMs: Schema.Number,
                    error: Schema.NullOr(Schema.String),
                    at: Schema.Number,
                }),
            ),
        }),
    ),
    /** The average of each part over the last 24 hours. */
    timing: Schema.NullOr(Timing),
    /** Which checks `timing` is of: the failed ones only when none succeeded. */
    avgTimingOf: Schema.NullOr(Schema.Literals(["successful", "failed"])),
    days: Schema.Array(Schema.Struct({ day: Schema.String, uptime: Num })),
    incidents: Schema.Array(
        Schema.Struct({
            id: Schema.String,
            startedAt: Schema.Number,
            resolvedAt: Num,
            durationMs: Num,
            reason: Schema.String,
            note: Schema.String,
        }),
    ),
});

const PublicMonitor = Schema.Struct({
    name: Schema.String,
    state: Schema.String,
    uptime90d: Num,
    uptime30d: Num,
    certDaysLeft: Num,
    days: Schema.Array(Schema.Struct({ day: Schema.String, uptime: Num })),
});

const Look = Schema.Struct({
    design: Schema.String,
    brandColor: Schema.String,
    brandUp: Schema.Boolean,
    corners: Schema.String,
    width: Schema.String,
    history: Schema.String,
    headerUrl: Schema.String,
});

export const PublicPage = Schema.Struct({
    title: Schema.String,
    description: Schema.String,
    logoUrl: Schema.String,
    footer: Schema.String,
    customCss: Schema.String,
    theme: Schema.String,
    look: Look,
    locked: Schema.Boolean,
    subscribe: Schema.Boolean,
    overall: Schema.String,
    groups: Schema.Array(
        Schema.Struct({ name: Schema.String, monitors: Schema.Array(PublicMonitor) }),
    ),
    incidents: Schema.Array(Schema.Struct({ monitor: Schema.String, since: Schema.Number })),
    maintenance: Schema.Array(
        Schema.Struct({
            title: Schema.String,
            startsAt: Schema.Number,
            endsAt: Schema.NullOr(Schema.Number),
        }),
    ),
    posts: Schema.Array(
        Schema.Struct({
            title: Schema.String,
            body: Schema.String,
            severity: Schema.String,
            resolved: Schema.Boolean,
            createdAt: Schema.Number,
        }),
    ),
});

type MonitorRow = typeof monitors.$inferSelect;

const BUCKET = 10 * 60_000;

type Seen = {
    checkedAt: number;
    ok: boolean;
    latencyMs: number;
    maintenance: boolean;
} & Partial<Timing>;

/** A day of checks in ten minute samples, oldest first. */
function seriesOf(rows: readonly Seen[], since: number) {
    const buckets = new Map<number, { ok: Seen[]; failed: Seen[]; down: boolean }>();
    for (const r of rows) {
        const key = Math.floor((r.checkedAt - since) / BUCKET);
        const b = buckets.get(key) ?? { ok: [], failed: [], down: false };
        (r.ok ? b.ok : b.failed).push(r);
        if (!r.ok && !r.maintenance) b.down = true;
        buckets.set(key, b);
    }
    return [...buckets].map(([key, b]) => ({
        t: since + key * BUCKET,
        latencyMs: b.ok.length ? meanLatency(b.ok) : null,
        down: b.down,
        timing: meanTiming(b.ok.length ? b.ok : b.failed),
    }));
}

/** The parts of a day's checks on average, and which checks those are. */
function averageOf(rows: readonly Seen[]) {
    const counted = rows.filter((r) => !r.maintenance);
    const good = counted.filter((r) => r.ok);
    const timing = meanTiming(good.length ? good : counted);
    return {
        timing,
        avgTimingOf: timing ? (good.length ? ("successful" as const) : ("failed" as const)) : null,
    };
}

/** Null too for a type that has no response time to average. */
const latencyOf = (m: { type: MonitorType }, latency: unknown): number | null =>
    latency === null || MONITOR_KINDS[m.type].source === "alerts"
        ? null
        : Math.round(Number(latency));

const unreadable = (reason: Parameters<typeof like>[0]) => like(reason, `${UNREADABLE}%`);

export function createQueries(db: any) {
    const q = <A>(run: () => PromiseLike<A>) => Effect.promise(run);

    const windows = (orgId: string) =>
        q(
            () =>
                db.select().from(maintenance).where(eq(maintenance.orgId, orgId)) as Promise<
                    (Window & { title: string })[]
                >,
        );

    const recent = (id: string, from: number) =>
        q(async () => {
            // The same choice as `averaged`, in SQL.
            const measured = sql`coalesce(${checks.dnsMs}, ${checks.connectMs}, ${checks.tlsMs}, ${checks.waitMs}, ${checks.downloadMs}) is not null`;
            const [row] = await db
                .select({
                    total: sql<number>`count(*)`,
                    up: sql<number>`coalesce(sum(case when ${checks.ok} then 1 else 0 end), 0)`,
                    latency: sql<
                        number | null
                    >`coalesce(avg(case when ${checks.ok} and ${measured} then ${checks.latencyMs} end), avg(case when ${checks.ok} then ${checks.latencyMs} end))`,
                })
                .from(checks)
                .where(
                    and(
                        eq(checks.monitorId, id),
                        gte(checks.checkedAt, from),
                        eq(checks.maintenance, false),
                        or(isNull(checks.error), not(unreadable(checks.error))),
                    ),
                );
            return row as { total: number; up: number; latency: number | null };
        });

    const daily = (id: string, now: number, n: number) =>
        q(async () => {
            const days = lastDays(now, n);
            const rows = (await db
                .select()
                .from(dailyStats)
                .where(
                    and(eq(dailyStats.monitorId, id), gte(dailyStats.day, days[0]!)),
                )) as (typeof dailyStats.$inferSelect)[];
            const byDay = new Map(rows.map((r) => [r.day, r]));
            return days.map((day) => {
                const r = byDay.get(day);
                return { day, up: r?.up ?? 0, total: r?.total ?? 0 };
            });
        });

    const sum = (days: { up: number; total: number }[]) =>
        days.reduce((acc, d) => ({ up: acc.up + d.up, total: acc.total + d.total }), {
            up: 0,
            total: 0,
        });

    const locationsFor = (orgId: string, now: number) => q(() => locationsOf(db, orgId, now));

    /** Which of these monitors nothing checks. Asked only when one of them is checked from a location. */
    const uncheckedOf = (orgId: string, rows: readonly MonitorRow[], now: number) =>
        Effect.gen(function* () {
            if (!rows.some(isLocated)) return new Set<string>();
            const online = onlineIds(yield* locationsFor(orgId, now));
            return new Set(rows.filter((m) => unchecked(m, online, now)).map((m) => m.id));
        });

    const view = (m: MonitorRow, now: number, ws: Window[], lost: ReadonlySet<string>) =>
        Effect.gen(function* () {
            const beats = (yield* q(() =>
                db
                    .select()
                    .from(checks)
                    .where(eq(checks.monitorId, m.id))
                    .orderBy(desc(checks.checkedAt))
                    .limit(HEARTBEATS),
            )) as (typeof checks.$inferSelect)[];
            const day = yield* recent(m.id, now - DAY_MS);
            const month = sum(yield* daily(m.id, now, 30));
            const last = beats[0];
            return {
                id: m.id,
                name: m.name,
                type: m.type,
                target: targetOf(m),
                host: m.host,
                port: m.port,
                intervalSec: m.intervalSec,
                timeoutMs: m.timeoutMs,
                acceptedStatus: m.acceptedStatus,
                method: m.method,
                headerNames: m.headers.map((h) => h.name),
                body: m.body,
                ignoreTls: m.ignoreTls,
                followRedirects: m.followRedirects,
                invert: m.invert,
                maxResponseMs: m.maxResponseMs,
                jsonPath: m.jsonPath,
                jsonOp: m.jsonOp,
                jsonExpected: m.jsonExpected,
                dnsType: m.dnsType,
                dnsServer: m.dnsServer,
                pushToken: m.pushToken ?? "",
                matchers: m.matchers,
                alertExpiryHours: m.alertExpiryHours,
                components: m.components,
                degradedIsDown: m.degradedIsDown,
                alertLastCallAt: m.alertLastCallAt,
                badgeToken: m.badgeToken ?? "",
                retryIntervalSec: m.retryIntervalSec,
                resendMinutes: m.resendMinutes,
                description: m.description,
                tags: m.tags,
                group: m.group,
                keyword: m.keyword,
                keywordMode: m.keywordMode,
                certWarnDays: m.certWarnDays,
                channelIds: m.channelIds,
                locationIds: m.locationIds,
                locationRule: m.locationRule,
                unchecked: lost.has(m.id),
                undecided: isLocated(m) && !lost.has(m.id) && m.undecidedAt !== null,
                paused: m.paused,
                state: m.state,
                failures: m.failures,
                retries: m.retries,
                maintenance: inMaintenance(ws, m.id, now),
                downSince: m.state === "down" ? m.failingSince : null,
                last: last
                    ? {
                          ok: last.ok,
                          status: last.status,
                          latencyMs: last.latencyMs,
                          certDaysLeft: last.certDaysLeft,
                          error: last.error,
                          at: last.checkedAt,
                          timing: timingOf((part) => last[part]),
                      }
                    : null,
                heartbeats: beats
                    .map((b) => ({
                        ok: b.ok,
                        latencyMs: b.latencyMs,
                        at: b.checkedAt,
                        maintenance: b.maintenance,
                    }))
                    .reverse(),
                uptime24h: uptimePct(Number(day.up), Number(day.total)),
                uptime30d: uptimePct(month.up, month.total),
                avgLatencyMs: latencyOf(m, day.latency),
            };
        });

    const overview = (orgId: string, now = Date.now()) =>
        Effect.gen(function* () {
            const rows = (yield* q(() =>
                db
                    .select()
                    .from(monitors)
                    .where(eq(monitors.orgId, orgId))
                    .orderBy(asc(monitors.createdAt)),
            )) as MonitorRow[];
            const ws = yield* windows(orgId);
            const lost = yield* uncheckedOf(orgId, rows, now);
            const list = yield* Effect.forEach(rows, (m) => view(m, now, ws, lost), {
                concurrency: 4,
            });
            return { now, monitors: list };
        });

    const byLocation = (m: MonitorRow, since: number, now: number) =>
        Effect.gen(function* () {
            const rows = (yield* q(() =>
                db
                    .select()
                    .from(locationChecks)
                    .where(
                        and(
                            eq(locationChecks.monitorId, m.id),
                            gte(locationChecks.roundAt, since),
                            isNotNull(locationChecks.reportedAt),
                        ),
                    )
                    .orderBy(asc(locationChecks.roundAt)),
            )) as (typeof locationChecks.$inferSelect)[];
            const ws = yield* windows(m.orgId);
            const list: LocationView[] = yield* locationsFor(m.orgId, now);
            return list
                .filter((l) => m.locationIds.includes(l.id))
                .map((l) => {
                    const own = rows
                        .filter((r) => r.locationId === l.id)
                        .map((r) => ({
                            ...r,
                            ok: r.ok === true,
                            latencyMs: r.latencyMs ?? 0,
                            checkedAt: r.roundAt,
                            maintenance: inMaintenance(ws, m.id, r.roundAt),
                        }));
                    const last = own.at(-1);
                    return {
                        id: l.id,
                        name: l.name,
                        status: l.status,
                        series: seriesOf(own, since),
                        ...averageOf(own),
                        recent: own.slice(-HEARTBEATS).map((r) => ({
                            ok: r.ok,
                            latencyMs: r.latencyMs,
                            at: r.checkedAt,
                            maintenance: r.maintenance,
                        })),
                        last: last
                            ? {
                                  ok: last.ok,
                                  latencyMs: last.latencyMs,
                                  error: last.error,
                                  at: last.checkedAt,
                              }
                            : null,
                    };
                });
        });

    const detail = (orgId: string, id: string, now = Date.now()) =>
        Effect.gen(function* () {
            const [own] = (yield* q(() =>
                db
                    .select()
                    .from(monitors)
                    .where(and(eq(monitors.id, id), eq(monitors.orgId, orgId))),
            )) as MonitorRow[];
            if (!own) return null;
            const since = now - DAY_MS;
            const rows = (yield* q(() =>
                db
                    .select()
                    .from(checks)
                    .where(and(eq(checks.monitorId, id), gte(checks.checkedAt, since)))
                    .orderBy(asc(checks.checkedAt)),
            )) as (typeof checks.$inferSelect)[];
            const series = seriesOf(rows, since);
            const perLocation = isLocated(own) ? yield* byLocation(own, since, now) : [];
            const days = (yield* daily(id, now, 30)).map((d) => ({
                day: d.day,
                uptime: uptimePct(d.up, d.total),
            }));
            const list = (yield* q(() =>
                db
                    .select()
                    .from(incidents)
                    .where(eq(incidents.monitorId, id))
                    .orderBy(desc(incidents.startedAt))
                    .limit(10),
            )) as (typeof incidents.$inferSelect)[];
            return {
                series,
                locations: perLocation,
                ...averageOf(rows),
                days,
                incidents: list.map((i) => ({
                    id: i.id,
                    startedAt: i.startedAt,
                    resolvedAt: i.resolvedAt,
                    durationMs: i.durationMs,
                    reason: i.reason,
                    note: i.note,
                })),
            };
        });

    const openIncidents = (ids: readonly string[]) =>
        q(async () =>
            ids.length === 0
                ? []
                : ((await db
                      .select()
                      .from(incidents)
                      .where(and(inArray(incidents.monitorId, ids), isNull(incidents.resolvedAt)))
                      .orderBy(desc(incidents.startedAt))) as (typeof incidents.$inferSelect)[]),
        );

    /** The monitors that are down only because a provider's status page could not be read. */
    const unknownOf = (open: readonly (typeof incidents.$inferSelect)[]) => {
        // The newest comes first, so it is the last one written here.
        const newest = new Map([...open].reverse().map((i) => [i.monitorId, i]));
        return new Set(
            [...newest.values()].flatMap((i) => (isUnreadable(i.reason) ? i.monitorId : [])),
        );
    };

    /**
     * The state for people outside the team, who should not read "down" where nobody said so, nor "up" where nothing
     * checks. One that was down stays down.
     */
    const publicState = (
        m: MonitorRow,
        ws: Window[],
        lost: ReadonlySet<string>,
        unknown: ReadonlySet<string>,
        now: number,
    ) => {
        if (inMaintenance(ws, m.id, now)) return "maintenance";
        if (m.paused) return "paused";
        if (m.state === "down") return unknown.has(m.id) ? "unknown" : "down";
        return lost.has(m.id) ? "unchecked" : m.state;
    };

    const publicPage = (slug: string, now = Date.now(), options: { certs?: boolean } = {}) =>
        Effect.gen(function* () {
            const [page] = (yield* q(() =>
                db.select().from(statusPages).where(eq(statusPages.slug, slug)),
            )) as (typeof statusPages.$inferSelect)[];
            if (!page) return null;
            const ids = [...new Set(page.groups.flatMap((g) => g.monitorIds))];
            const rows = ids.length
                ? ((yield* q(() =>
                      db
                          .select()
                          .from(monitors)
                          .where(and(inArray(monitors.id, ids), eq(monitors.orgId, page.orgId))),
                  )) as MonitorRow[])
                : [];
            const byId = new Map(rows.map((m) => [m.id, m]));
            const ws = yield* windows(page.orgId);
            const lost = yield* uncheckedOf(page.orgId, rows, now);

            const open = yield* openIncidents(ids);
            const unknown = unknownOf(open);
            const stateOf = (m: MonitorRow) => publicState(m, ws, lost, unknown, now);
            const groups = yield* Effect.forEach(page.groups, (g) =>
                Effect.gen(function* () {
                    const list = yield* Effect.forEach(
                        g.monitorIds.flatMap((id) => byId.get(id) ?? []),
                        (m) =>
                            Effect.gen(function* () {
                                const days = yield* daily(m.id, now, 90);
                                const total = sum(days);
                                const month = sum(days.slice(-30));
                                const [latest] =
                                    (options.certs || page.showCertExpiry) && m.type === "cert"
                                        ? ((yield* q(() =>
                                              db
                                                  .select({ days: checks.certDaysLeft })
                                                  .from(checks)
                                                  .where(eq(checks.monitorId, m.id))
                                                  .orderBy(desc(checks.checkedAt))
                                                  .limit(1),
                                          )) as { days: number | null }[])
                                        : [];
                                return {
                                    name: m.name,
                                    state: stateOf(m),
                                    uptime90d: uptimePct(total.up, total.total),
                                    uptime30d: uptimePct(month.up, month.total),
                                    certDaysLeft: latest?.days ?? null,
                                    days: days.map((d) => ({
                                        day: d.day,
                                        uptime: uptimePct(d.up, d.total),
                                    })),
                                };
                            }),
                    );
                    return { name: g.name, monitors: list };
                }),
            );

            const states = groups.flatMap((g) => g.monitors.map((m) => m.state));
            const down = states.filter((s) => s === "down").length;
            const overall =
                down > 0
                    ? down === states.length
                        ? "outage"
                        : "degraded"
                    : states.includes("maintenance")
                      ? "maintenance"
                      : states.includes("unchecked")
                        ? "unchecked"
                        : states.includes("unknown")
                          ? "nodata"
                          : states.includes("up")
                            ? "operational"
                            : "unknown";

            const posts = (yield* q(() =>
                db
                    .select()
                    .from(statusPosts)
                    .where(eq(statusPosts.pageId, page.id))
                    .orderBy(desc(statusPosts.createdAt))
                    .limit(50),
            )) as (typeof statusPosts.$inferSelect)[];
            const shown = posts
                .filter((p) => !p.resolved || p.createdAt > now - 14 * DAY_MS)
                .slice(0, 20);

            return {
                title: page.title,
                description: page.description,
                logoUrl: page.logoUrl,
                footer: page.footer,
                customCss: safeCss(page.customCss),
                theme: page.theme,
                look: lookSettings(page),
                locked: false,
                subscribe: page.emailUpdates !== "off",
                overall,
                groups,
                incidents: open.flatMap((i) => {
                    const m = byId.get(i.monitorId);
                    return m && !unknown.has(m.id) && !inMaintenance(ws, m.id, now)
                        ? [{ monitor: m.name, since: i.startedAt }]
                        : [];
                }),
                maintenance: ws
                    .filter((w) => ids.some((id) => w.monitorIds.includes(id)))
                    .flatMap((w) => {
                        const o = currentOrNext(w, now);
                        return o
                            ? [{ title: w.title, startsAt: o.startsAt, endsAt: o.endsAt }]
                            : [];
                    })
                    .sort((a, b) => a.startsAt - b.startsAt),
                posts: shown.map((p) => ({
                    title: p.title,
                    body: p.body,
                    severity: p.severity,
                    resolved: p.resolved,
                    createdAt: p.createdAt,
                })),
            };
        });

    const one = (orgId: string, id: string, now = Date.now()) =>
        Effect.gen(function* () {
            const [row] = (yield* q(() =>
                db
                    .select()
                    .from(monitors)
                    .where(and(eq(monitors.id, id), eq(monitors.orgId, orgId))),
            )) as MonitorRow[];
            if (!row) return null;
            const lost = yield* uncheckedOf(orgId, [row], now);
            return yield* view(row, now, yield* windows(orgId), lost);
        });

    const incidentList = (
        orgId: string,
        filter: { open: boolean; since: number | null },
        limit = 100,
    ) =>
        q(async () => {
            const rows = (await db
                .select({ incident: incidents, name: monitors.name })
                .from(incidents)
                .innerJoin(monitors, eq(monitors.id, incidents.monitorId))
                .where(
                    and(
                        eq(incidents.orgId, orgId),
                        filter.open ? isNull(incidents.resolvedAt) : undefined,
                        filter.since === null
                            ? undefined
                            : or(
                                  gte(incidents.startedAt, filter.since),
                                  gte(incidents.resolvedAt, filter.since),
                              ),
                    ),
                )
                .orderBy(desc(incidents.startedAt))
                .limit(limit)) as { incident: typeof incidents.$inferSelect; name: string }[];
            return rows.map(({ incident: i, name }) => ({ ...i, monitorName: name }));
        });

    const changes = (orgId: string, since: number, now = Date.now(), limit = 200) =>
        Effect.gen(function* () {
            const list = yield* incidentList(orgId, { open: false, since }, limit);
            const ws = (yield* windows(orgId)) as (Window & { title: string })[];
            const names = new Map(
                (
                    (yield* q(() =>
                        db
                            .select({ id: monitors.id, name: monitors.name })
                            .from(monitors)
                            .where(eq(monitors.orgId, orgId)),
                    )) as { id: string; name: string }[]
                ).map((m) => [m.id, m.name]),
            );
            type Change = {
                at: number;
                event: string;
                monitorId: string;
                monitor: string;
                detail: string;
            };
            const out: Change[] = [];
            // An incident that ends as the next begins was replaced: the monitor stayed down.
            const starts = new Set(list.map((i) => `${i.monitorId}:${i.startedAt}`));
            for (const i of list) {
                if (i.startedAt >= since)
                    out.push({
                        at: i.startedAt,
                        event: "down",
                        monitorId: i.monitorId,
                        monitor: i.monitorName,
                        detail: i.reason,
                    });
                if (
                    i.resolvedAt !== null &&
                    i.resolvedAt >= since &&
                    !starts.has(`${i.monitorId}:${i.resolvedAt}`)
                )
                    out.push({
                        at: i.resolvedAt,
                        event: "up",
                        monitorId: i.monitorId,
                        monitor: i.monitorName,
                        // An up that only means alerts went quiet must not read like a recovery.
                        detail: i.note,
                    });
            }
            for (const w of ws)
                for (const { at, event } of transitions(w, since, now))
                    for (const monitorId of w.monitorIds)
                        if (names.has(monitorId))
                            out.push({
                                at,
                                event,
                                monitorId,
                                monitor: names.get(monitorId)!,
                                detail: w.title,
                            });
            return out.sort((a, b) => b.at - a.at).slice(0, limit);
        });

    const pageList = (orgId: string) =>
        q(
            () =>
                db
                    .select()
                    .from(statusPages)
                    .where(eq(statusPages.orgId, orgId))
                    .orderBy(asc(statusPages.createdAt)) as Promise<
                    (typeof statusPages.$inferSelect)[]
                >,
        );

    const badge = (token: string, now = Date.now()) =>
        Effect.gen(function* () {
            const [m] = (yield* q(() =>
                db.select().from(monitors).where(eq(monitors.badgeToken, token)),
            )) as MonitorRow[];
            if (!m) return null;
            const ws = yield* windows(m.orgId);
            const day = yield* recent(m.id, now - DAY_MS);
            const days = yield* daily(m.id, now, 30);
            const week = sum(days.slice(-7));
            const month = sum(days);
            return {
                name: m.name,
                state: publicState(
                    m,
                    ws,
                    yield* uncheckedOf(m.orgId, [m], now),
                    unknownOf(yield* openIncidents([m.id])),
                    now,
                ),
                uptime24h: uptimePct(Number(day.up), Number(day.total)),
                uptime7d: uptimePct(week.up, week.total),
                uptime30d: uptimePct(month.up, month.total),
                avgLatencyMs: latencyOf(m, day.latency),
            };
        });

    const feed = (slug: string, now = Date.now()) =>
        Effect.gen(function* () {
            const [page] = (yield* q(() =>
                db.select().from(statusPages).where(eq(statusPages.slug, slug)),
            )) as (typeof statusPages.$inferSelect)[];
            if (!page) return null;
            const ids = [...new Set(page.groups.flatMap((g) => g.monitorIds))];
            const since = now - 14 * DAY_MS;
            const rows = ids.length
                ? ((yield* q(() =>
                      db
                          .select({ id: monitors.id, name: monitors.name })
                          .from(monitors)
                          .where(and(inArray(monitors.id, ids), eq(monitors.orgId, page.orgId))),
                  )) as { id: string; name: string }[])
                : [];
            const names = new Map(rows.map((m) => [m.id, m.name]));
            // Where an outage of a status page was closed because the page went silent, not because it ended.
            const silent = alias(incidents, "silent");
            const list = names.size
                ? ((yield* q(() =>
                      db
                          .select({ ...getTableColumns(incidents), silent: silent.id })
                          .from(incidents)
                          .leftJoin(
                              silent,
                              and(
                                  eq(silent.monitorId, incidents.monitorId),
                                  eq(silent.startedAt, incidents.resolvedAt),
                                  unreadable(silent.reason),
                              ),
                          )
                          .where(
                              and(
                                  inArray(incidents.monitorId, [...names.keys()]),
                                  not(unreadable(incidents.reason)),
                                  or(isNull(incidents.resolvedAt), gte(incidents.startedAt, since)),
                              ),
                          )
                          .orderBy(desc(incidents.startedAt))
                          .limit(50),
                  )) as (typeof incidents.$inferSelect & { silent: string | null })[])
                : [];
            const posts = (yield* q(() =>
                db
                    .select()
                    .from(statusPosts)
                    .where(eq(statusPosts.pageId, page.id))
                    .orderBy(desc(statusPosts.createdAt))
                    .limit(50),
            )) as (typeof statusPosts.$inferSelect)[];
            const items: FeedItem[] = [
                ...posts.map((p) => ({
                    id: `post:${p.id}`,
                    title: `${p.resolved ? "[Resolved] " : ""}${p.title}`,
                    body: p.body,
                    at: p.createdAt,
                })),
                ...list.map((i) => ({
                    id: `incident:${i.id}`,
                    title:
                        i.resolvedAt === null
                            ? `${names.get(i.monitorId)} is not responding`
                            : `${names.get(i.monitorId)} was down`,
                    body:
                        i.resolvedAt === null
                            ? "Investigating."
                            : `${i.silent ? "There is no data after" : "Resolved after"} ${Math.max(1, Math.round((i.resolvedAt - i.startedAt) / 60_000))} min.`,
                    at: i.startedAt,
                })),
            ].sort((a, b) => b.at - a.at);
            return { page, items: items.slice(0, 50) };
        });

    /** Confirmed email subscribers of one page. */
    const subscriberCount = (pageId: string) =>
        q(async () => {
            const [row] = await db
                .select({ n: count() })
                .from(statusSubscribers)
                .where(
                    and(
                        eq(statusSubscribers.pageId, pageId),
                        isNotNull(statusSubscribers.confirmedAt),
                    ),
                );
            return Number(row.n);
        });

    return {
        overview,
        detail,
        publicPage,
        one,
        incidentList,
        changes,
        pageList,
        badge,
        feed,
        subscriberCount,
        locations: locationsFor,
    };
}
