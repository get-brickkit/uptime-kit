import {
    and,
    asc,
    between,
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
    type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Effect, Schema } from "effect";
import { isLocated } from "../web/shared/locations";
import { currentOrNext, transitions } from "../web/shared/maintenance";
import { meanLatency, meanTiming, Timing, TIMING_PARTS, timingOf } from "../web/shared/timing";
import {
    DAY_MS,
    inMaintenance,
    isActive,
    lastDays,
    targetOf,
    uptimePct,
    type Window,
} from "./logic";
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
type PageRow = typeof statusPages.$inferSelect;
/** What tells whether anything still checks a monitor. */
type CheckedRow = Pick<
    MonitorRow,
    "id" | "paused" | "locationIds" | "intervalSec" | "lastCheckedAt" | "undecidedAt" | "createdAt"
>;
type ShownRow = CheckedRow &
    Pick<MonitorRow, "name" | "type" | "state"> & {
        certDaysLeft?: number | null;
    };
type Day = { up: number; total: number };

/** Many rows as one JSON value. Postgres writes it and `JSON.parse` reads it, for much less CPU than decoding each row. */
const json = (value: SQL) => sql`${value}::text`.mapWith((text) => JSON.parse(text as string));

interface ViewRow {
    m: MonitorRow;
    beats: Beat[];
    day: { total: string; up: string; latency: string | null };
    month: { up: string | null; total: string | null } | null;
}

type Beat = [
    ok: boolean,
    latencyMs: number,
    at: number,
    maintenance: boolean,
    status: number | null,
    certDaysLeft: number | null,
    error: string | null,
    parts: Parts,
];

/** A check's timing without its names, in the order of `TIMING_PARTS`. */
type Parts = (number | null)[];
type CompactCheck = [
    checkedAt: number,
    ok: boolean,
    maintenance: boolean,
    latencyMs: number,
    parts: Parts,
];
const timingParts = sql`json_build_array(${sql.join(
    TIMING_PARTS.map(([part]) => checks[part]),
    sql`, `,
)})`;
const namedParts = (parts: Parts) =>
    Object.fromEntries(TIMING_PARTS.map(([part], i) => [part, parts[i] ?? null])) as Timing;

/** The monitors under maintenance at `now`. Works out each window once, however many monitors ask. */
const quietAt = (ws: Window[], now: number) => {
    const ids = new Set(
        ws.flatMap((w) => (w.monitorIds.length > 0 && isActive(w, now) ? w.monitorIds : [])),
    );
    return (id: string) => ids.has(id);
};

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

    /** A day at a time for each monitor. Reads the table once, as it has no index by monitor. */
    const daily = (ids: string[], now: number, n: number) =>
        q(async () => {
            const days = lastDays(now, n);
            const rows: { id: string; days: Record<string, [up: number, total: number]> }[] =
                ids.length === 0
                    ? []
                    : await db
                          .select({
                              id: dailyStats.monitorId,
                              days: json(
                                  sql`json_object_agg(${dailyStats.day}, json_build_array(${dailyStats.up}, ${dailyStats.total}))`,
                              ),
                          })
                          .from(dailyStats)
                          .where(
                              and(
                                  inArray(dailyStats.monitorId, ids),
                                  between(dailyStats.day, days[0]!, days.at(-1)!),
                              ),
                          )
                          .groupBy(dailyStats.monitorId);
            const byId = new Map(rows.map((r) => [r.id, r.days]));
            return (id: string) => {
                const found = byId.get(id);
                return days.map((day) => {
                    const [up, total] = found?.[day] ?? [0, 0];
                    return { day, up, total };
                });
            };
        });

    const sum = (days: Day[]) =>
        days.reduce<Day>((acc, d) => ({ up: acc.up + d.up, total: acc.total + d.total }), {
            up: 0,
            total: 0,
        });

    // The same choice as `averaged`, in SQL.
    const measured = sql`coalesce(${checks.dnsMs}, ${checks.connectMs}, ${checks.tlsMs}, ${checks.waitMs}, ${checks.downloadMs}) is not null`;
    const dayFigures = {
        total: sql<string>`count(*)`.as("day_total"),
        up: sql<string>`count(*) filter (where ${checks.ok})`.as("day_up"),
        latency: sql<
            string | null
        >`coalesce(avg(${checks.latencyMs}) filter (where ${checks.ok} and ${measured}), avg(${checks.latencyMs}) filter (where ${checks.ok}))`.as(
            "day_latency",
        ),
    };
    const lastDay = (id: unknown, now: number) =>
        and(
            eq(checks.monitorId, id as string),
            gte(checks.checkedAt, now - DAY_MS),
            eq(checks.maintenance, false),
            or(isNull(checks.error), not(unreadable(checks.error))),
        );

    const locationsFor = (orgId: string, now: number) => q(() => locationsOf(db, orgId, now));

    /** Which of these monitors nothing checks. Asked only when one of them is checked from a location. */
    const uncheckedOf = (orgId: string, rows: readonly CheckedRow[], now: number) =>
        Effect.gen(function* () {
            if (!rows.some(isLocated)) return new Set<string>();
            const online = onlineIds(yield* locationsFor(orgId, now));
            return new Set(rows.filter((m) => unchecked(m, online, now)).map((m) => m.id));
        });

    /** Monitors with all that their view shows, in one statement however many there are. */
    const views = (where: SQL | undefined, orgId: string, now: number) =>
        Effect.gen(function* () {
            const days = lastDays(now, 30);
            const latest = db
                .select({
                    ok: checks.ok,
                    latencyMs: checks.latencyMs,
                    checkedAt: checks.checkedAt,
                    maintenance: checks.maintenance,
                    status: checks.status,
                    certDaysLeft: checks.certDaysLeft,
                    error: checks.error,
                    parts: timingParts.as("parts"),
                })
                .from(checks)
                .where(eq(checks.monitorId, monitors.id))
                .orderBy(desc(checks.checkedAt))
                .limit(HEARTBEATS)
                .as("latest");
            const beats = db
                .select({
                    list: sql`coalesce(json_agg(json_build_array(${latest.ok}, ${latest.latencyMs}, ${latest.checkedAt}, ${latest.maintenance}, ${latest.status}, ${latest.certDaysLeft}, ${latest.error}, ${latest.parts}) order by ${latest.checkedAt} desc), '[]')`.as(
                        "list",
                    ),
                })
                .from(latest)
                .as("beats");
            const day = db
                .select(dayFigures)
                .from(checks)
                .where(lastDay(monitors.id, now))
                .as("day");
            const month = db
                .select({
                    monitorId: dailyStats.monitorId,
                    up: sql`sum(${dailyStats.up})`.as("month_up"),
                    total: sql`sum(${dailyStats.total})`.as("month_total"),
                })
                .from(dailyStats)
                .where(between(dailyStats.day, days[0]!, days.at(-1)!))
                .groupBy(dailyStats.monitorId)
                .as("month");
            const [rows, ws] = yield* Effect.all(
                [
                    q(
                        () =>
                            db
                                .select({
                                    m: monitors,
                                    beats: json(sql`${beats.list}`),
                                    day: { total: day.total, up: day.up, latency: day.latency },
                                    month: { up: month.up, total: month.total },
                                })
                                .from(monitors)
                                .leftJoinLateral(beats, sql`true`)
                                .leftJoinLateral(day, sql`true`)
                                .leftJoin(month, eq(month.monitorId, monitors.id))
                                .where(where)
                                .orderBy(asc(monitors.createdAt)) as Promise<ViewRow[]>,
                    ),
                    windows(orgId),
                ],
                { concurrency: "unbounded" },
            );
            const quiet = quietAt(ws, now);
            const lost = yield* uncheckedOf(
                orgId,
                rows.map((row) => row.m),
                now,
            );
            return rows.map((row) => view(row, quiet, lost));
        });

    const view = (
        { m, beats, day, month }: ViewRow,
        quiet: (id: string) => boolean,
        lost: ReadonlySet<string>,
    ) => {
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
            maintenance: quiet(m.id),
            downSince: m.state === "down" ? m.failingSince : null,
            last: last
                ? {
                      ok: last[0],
                      status: last[4],
                      latencyMs: last[1],
                      certDaysLeft: last[5],
                      error: last[6],
                      at: last[2],
                      timing: timingOf((part) => namedParts(last[7])[part]),
                  }
                : null,
            heartbeats: beats
                .map(([ok, latencyMs, at, maintenance]) => ({ ok, latencyMs, at, maintenance }))
                .reverse(),
            uptime24h: uptimePct(Number(day.up), Number(day.total)),
            uptime30d: uptimePct(Number(month?.up ?? 0), Number(month?.total ?? 0)),
            avgLatencyMs: latencyOf(m, day.latency),
        };
    };

    const overview = (orgId: string, now = Date.now()) =>
        Effect.map(views(eq(monitors.orgId, orgId), orgId, now), (list) => ({
            now,
            monitors: list,
        }));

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
            const compact = json(
                sql`coalesce(json_agg(json_build_array(${checks.checkedAt}, ${checks.ok}, ${checks.maintenance}, ${checks.latencyMs}, ${timingParts}) order by ${checks.checkedAt}), '[]')`,
            );
            const [[found], dailyOf, list] = yield* Effect.all(
                [
                    q(
                        () =>
                            db
                                .select({ list: compact })
                                .from(checks)
                                .where(
                                    and(eq(checks.monitorId, id), gte(checks.checkedAt, since)),
                                ) as Promise<{ list: CompactCheck[] }[]>,
                    ),
                    daily([id], now, 30),
                    q(
                        () =>
                            db
                                .select()
                                .from(incidents)
                                .where(eq(incidents.monitorId, id))
                                .orderBy(desc(incidents.startedAt))
                                .limit(10) as Promise<(typeof incidents.$inferSelect)[]>,
                    ),
                ],
                { concurrency: "unbounded" },
            );
            const rows = found!.list.map(([checkedAt, ok, maintenance, latencyMs, parts]) => ({
                checkedAt,
                ok,
                maintenance,
                latencyMs,
                ...namedParts(parts),
            }));
            const series = seriesOf(rows, since);
            const perLocation = isLocated(own) ? yield* byLocation(own, since, now) : [];
            const days = dailyOf(id).map((d) => ({
                day: d.day,
                uptime: uptimePct(d.up, d.total),
            }));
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

    const pageOf = (slug: string) =>
        q(async () => {
            const [page] = await db.select().from(statusPages).where(eq(statusPages.slug, slug));
            return page as PageRow | undefined;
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
        m: ShownRow,
        quiet: (id: string) => boolean,
        lost: ReadonlySet<string>,
        unknown: ReadonlySet<string>,
    ) => {
        if (quiet(m.id)) return "maintenance";
        if (m.paused) return "paused";
        if (m.state === "down") return unknown.has(m.id) ? "unknown" : "down";
        return lost.has(m.id) ? "unchecked" : m.state;
    };

    const publicPage = (page: PageRow, now = Date.now(), options: { certs?: boolean } = {}) =>
        Effect.gen(function* () {
            const ids = [...new Set(page.groups.flatMap((g) => g.monitorIds))];
            const latestCert = db
                .select({ days: checks.certDaysLeft })
                .from(checks)
                .where(and(eq(checks.monitorId, monitors.id), eq(monitors.type, "cert")))
                .orderBy(desc(checks.checkedAt))
                .limit(1)
                .as("latest_cert");
            const shownMonitor = {
                id: monitors.id,
                name: monitors.name,
                type: monitors.type,
                paused: monitors.paused,
                state: monitors.state,
                locationIds: monitors.locationIds,
                intervalSec: monitors.intervalSec,
                lastCheckedAt: monitors.lastCheckedAt,
                undecidedAt: monitors.undecidedAt,
                createdAt: monitors.createdAt,
            };
            const ofPage = and(inArray(monitors.id, ids), eq(monitors.orgId, page.orgId));
            const [rows, dailyOf, ws, open, posts] = yield* Effect.all(
                [
                    q(
                        async () =>
                            (ids.length === 0
                                ? []
                                : options.certs || page.showCertExpiry
                                  ? await db
                                        .select({ ...shownMonitor, certDaysLeft: latestCert.days })
                                        .from(monitors)
                                        .leftJoinLateral(latestCert, sql`true`)
                                        .where(ofPage)
                                  : await db
                                        .select(shownMonitor)
                                        .from(monitors)
                                        .where(ofPage)) as ShownRow[],
                    ),
                    daily(ids, now, 90),
                    windows(page.orgId),
                    openIncidents(ids),
                    q(
                        () =>
                            db
                                .select()
                                .from(statusPosts)
                                .where(eq(statusPosts.pageId, page.id))
                                .orderBy(desc(statusPosts.createdAt))
                                .limit(50) as Promise<(typeof statusPosts.$inferSelect)[]>,
                    ),
                ],
                { concurrency: "unbounded" },
            );
            const byId = new Map(rows.map((m) => [m.id, m]));
            const quiet = quietAt(ws, now);
            const unknown = unknownOf(open);
            const lost = yield* uncheckedOf(page.orgId, rows, now);
            const groups = page.groups.map((g) => ({
                name: g.name,
                monitors: g.monitorIds.flatMap((id) => {
                    const m = byId.get(id);
                    if (!m) return [];
                    const days = dailyOf(id);
                    const total = sum(days);
                    const month = sum(days.slice(-30));
                    return [
                        {
                            name: m.name,
                            state: publicState(m, quiet, lost, unknown),
                            uptime90d: uptimePct(total.up, total.total),
                            uptime30d: uptimePct(month.up, month.total),
                            certDaysLeft: m.certDaysLeft ?? null,
                            days: days.map((d) => ({
                                day: d.day,
                                uptime: uptimePct(d.up, d.total),
                            })),
                        },
                    ];
                }),
            }));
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
                    return m && !unknown.has(m.id) && !quiet(m.id)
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
        Effect.map(
            views(and(eq(monitors.id, id), eq(monitors.orgId, orgId)), orgId, now),
            ([found]) => found ?? null,
        );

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
            const [ws, open, [day], dailyOf] = yield* Effect.all(
                [
                    windows(m.orgId),
                    openIncidents([m.id]),
                    q(
                        () =>
                            db.select(dayFigures).from(checks).where(lastDay(m.id, now)) as Promise<
                                ViewRow["day"][]
                            >,
                    ),
                    daily([m.id], now, 30),
                ],
                { concurrency: "unbounded" },
            );
            const days = dailyOf(m.id);
            const week = sum(days.slice(-7));
            const month = sum(days);
            return {
                name: m.name,
                state: publicState(
                    m,
                    quietAt(ws, now),
                    yield* uncheckedOf(m.orgId, [m], now),
                    unknownOf(open),
                ),
                uptime24h: uptimePct(Number(day!.up), Number(day!.total)),
                uptime7d: uptimePct(week.up, week.total),
                uptime30d: uptimePct(month.up, month.total),
                avgLatencyMs: latencyOf(m, day!.latency),
            };
        });

    const feed = (slug: string, now = Date.now()) =>
        Effect.gen(function* () {
            const page = yield* pageOf(slug);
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
        pageOf,
        subscriberCount,
        locations: locationsFor,
    };
}
