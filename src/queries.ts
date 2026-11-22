import { and, asc, desc, eq, gte, inArray, isNull, or, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { currentOrNext, transitions } from "./maintenance";
import { DAY_MS, inMaintenance, lastDays, targetOf, uptimePct, type Window } from "./logic";
import { safeCss, type FeedItem } from "./pages";
import {
    checks,
    dailyStats,
    incidents,
    maintenance,
    monitors,
    statusPages,
    statusPosts,
} from "./schema";

const Num = Schema.NullOr(Schema.Number);

export const HEARTBEATS = 50;

// OUTPUT SCHEMAS: the typed client reads its types from these.

export const Heartbeat = Schema.Struct({
    ok: Schema.Boolean,
    latencyMs: Schema.Number,
    at: Schema.Number,
    maintenance: Schema.Boolean,
});

export const MonitorView = Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    type: Schema.String,
    /** The address without credentials, query or fragment, or `host:port`. */
    target: Schema.String,
    /** What the settings form starts from. The address itself is never sent back: see `target`. */
    host: Schema.String,
    port: Schema.Number,
    intervalSec: Schema.Number,
    timeoutMs: Schema.Number,
    acceptedStatus: Schema.String,
    method: Schema.String,
    /** Only the names: header values are secrets. */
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
    /** The secret in a push monitor's address; empty for the other types. */
    pushToken: Schema.String,
    /** Set while badges are on for the monitor; empty otherwise. */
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
    paused: Schema.Boolean,
    /** `pending` until the first check; `up` and `down` after. */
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

export const Detail = Schema.Struct({
    series: Schema.Array(Schema.Struct({ t: Schema.Number, latencyMs: Num, down: Schema.Boolean })),
    days: Schema.Array(Schema.Struct({ day: Schema.String, uptime: Num })),
    incidents: Schema.Array(
        Schema.Struct({
            id: Schema.String,
            startedAt: Schema.Number,
            resolvedAt: Num,
            durationMs: Num,
            reason: Schema.String,
        }),
    ),
});

const PublicMonitor = Schema.Struct({
    name: Schema.String,
    /** `up`, `down`, `pending`, `paused` or `maintenance`. */
    state: Schema.String,
    uptime90d: Num,
    /** Days left on the certificate, when the page shows them and the monitor checks one. */
    certDaysLeft: Num,
    days: Schema.Array(Schema.Struct({ day: Schema.String, uptime: Num })),
});

export const PublicPage = Schema.Struct({
    title: Schema.String,
    description: Schema.String,
    logoUrl: Schema.String,
    footer: Schema.String,
    customCss: Schema.String,
    /** `auto`, `light` or `dark`. */
    theme: Schema.String,
    /** True when the page asks for its password: everything below is then empty. */
    locked: Schema.Boolean,
    /** `operational`, `degraded`, `outage`, `maintenance` or `unknown`. */
    overall: Schema.String,
    groups: Schema.Array(
        Schema.Struct({ name: Schema.String, monitors: Schema.Array(PublicMonitor) }),
    ),
    incidents: Schema.Array(Schema.Struct({ monitor: Schema.String, since: Schema.Number })),
    maintenance: Schema.Array(
        Schema.Struct({
            title: Schema.String,
            startsAt: Schema.Number,
            /** Null while a manual window has no end. */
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

/** Everything the screens read. `db` is the service's own database. */
export function createQueries(db: any) {
    // A failed query is a defect: logged, and a 500 to the caller.
    const q = <A>(run: () => PromiseLike<A>) => Effect.promise(run);

    const windows = (orgId: string) =>
        q(
            () =>
                db.select().from(maintenance).where(eq(maintenance.orgId, orgId)) as Promise<
                    (Window & { title: string })[]
                >,
        );

    /** Up and total of the checks since `from`, left out of maintenance. */
    const recent = (id: string, from: number) =>
        q(async () => {
            const [row] = await db
                .select({
                    total: sql<number>`count(*)`,
                    up: sql<number>`coalesce(sum(case when ${checks.ok} then 1 else 0 end), 0)`,
                    latency: sql<
                        number | null
                    >`avg(case when ${checks.ok} then ${checks.latencyMs} end)`,
                })
                .from(checks)
                .where(
                    and(
                        eq(checks.monitorId, id),
                        gte(checks.checkedAt, from),
                        eq(checks.maintenance, false),
                    ),
                );
            return row as { total: number; up: number; latency: number | null };
        });

    /** Daily uptime of the last `n` days, oldest first; a day with no checks has none. */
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

    const view = (m: MonitorRow, now: number, ws: Window[]) =>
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
                avgLatencyMs: day.latency === null ? null : Math.round(Number(day.latency)),
            };
        });

    /** The monitors of one account. */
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
            const list = yield* Effect.forEach(rows, (m) => view(m, now, ws), {
                concurrency: 4,
            });
            return { now, monitors: list };
        });

    /** The 24 hour chart in ten minute buckets, the last 30 days, and the latest incidents. */
    const detail = (orgId: string, id: string, now = Date.now()) =>
        Effect.gen(function* () {
            const [own] = (yield* q(() =>
                db
                    .select({ id: monitors.id })
                    .from(monitors)
                    .where(and(eq(monitors.id, id), eq(monitors.orgId, orgId))),
            )) as { id: string }[];
            // Someone else's monitor looks like one that does not exist.
            if (!own) return null;
            const since = now - DAY_MS;
            const rows = (yield* q(() =>
                db
                    .select()
                    .from(checks)
                    .where(and(eq(checks.monitorId, id), gte(checks.checkedAt, since)))
                    .orderBy(asc(checks.checkedAt)),
            )) as (typeof checks.$inferSelect)[];
            const BUCKET = 10 * 60_000;
            const buckets = new Map<number, { sum: number; n: number; down: boolean }>();
            for (const r of rows) {
                const key = Math.floor((r.checkedAt - since) / BUCKET);
                const b = buckets.get(key) ?? { sum: 0, n: 0, down: false };
                if (r.ok) {
                    b.sum += r.latencyMs;
                    b.n += 1;
                } else if (!r.maintenance) b.down = true;
                buckets.set(key, b);
            }
            const series = [...buckets].map(([key, b]) => ({
                t: since + key * BUCKET,
                latencyMs: b.n === 0 ? null : Math.round(b.sum / b.n),
                down: b.down,
            }));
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
                days,
                incidents: list.map((i) => ({
                    id: i.id,
                    startedAt: i.startedAt,
                    resolvedAt: i.resolvedAt,
                    durationMs: i.durationMs,
                    reason: i.reason,
                })),
            };
        });

    /**
     * One status page for the public. It carries names, states and figures, and
     * nothing that says how the monitors are reached: no ids, addresses, hosts,
     * error text or channels.
     */
    const publicPage = (slug: string, now = Date.now()) =>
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
                          // Only the page's organization's monitors, whatever ids its groups hold.
                          .where(and(inArray(monitors.id, ids), eq(monitors.orgId, page.orgId))),
                  )) as MonitorRow[])
                : [];
            const byId = new Map(rows.map((m) => [m.id, m]));
            const ws = yield* windows(page.orgId);

            const stateOf = (m: MonitorRow) =>
                inMaintenance(ws, m.id, now) ? "maintenance" : m.paused ? "paused" : m.state;
            const groups = yield* Effect.forEach(page.groups, (g) =>
                Effect.gen(function* () {
                    const list = yield* Effect.forEach(
                        g.monitorIds.flatMap((id) => byId.get(id) ?? []),
                        (m) =>
                            Effect.gen(function* () {
                                const days = yield* daily(m.id, now, 90);
                                const total = sum(days);
                                const [latest] =
                                    page.showCertExpiry && m.type === "cert"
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
                      : states.includes("up")
                        ? "operational"
                        : "unknown";

            const open = ids.length
                ? ((yield* q(() =>
                      db
                          .select()
                          .from(incidents)
                          .where(
                              and(inArray(incidents.monitorId, ids), isNull(incidents.resolvedAt)),
                          )
                          .orderBy(desc(incidents.startedAt)),
                  )) as (typeof incidents.$inferSelect)[])
                : [];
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
                // Cleaned when saved, and again here for a row written some other way.
                customCss: safeCss(page.customCss),
                theme: page.theme,
                locked: false,
                overall,
                groups,
                incidents: open.flatMap((i) => {
                    const m = byId.get(i.monitorId);
                    return m && !inMaintenance(ws, m.id, now)
                        ? [{ monitor: m.name, since: i.startedAt }]
                        : [];
                }),
                // What is on now or next, for each window: a repeating one is announced a run at a time.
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

    /** One monitor of the organization, as the overview shows it; someone else's looks like one that does not exist. */
    const one = (orgId: string, id: string, now = Date.now()) =>
        Effect.gen(function* () {
            const [row] = (yield* q(() =>
                db
                    .select()
                    .from(monitors)
                    .where(and(eq(monitors.id, id), eq(monitors.orgId, orgId))),
            )) as MonitorRow[];
            return row ? yield* view(row, now, yield* windows(orgId)) : null;
        });

    /** The organization's incidents, newest first: the open ones, or all of them that began or ended since `since`. */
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

    /**
     * What changed state since `since`, newest first: a monitor going down or coming back,
     * and a maintenance window beginning or ending for it. Windows still in the future are not changes yet.
     */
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
            for (const i of list) {
                if (i.startedAt >= since)
                    out.push({
                        at: i.startedAt,
                        event: "down",
                        monitorId: i.monitorId,
                        monitor: i.monitorName,
                        detail: i.reason,
                    });
                if (i.resolvedAt !== null && i.resolvedAt >= since)
                    out.push({
                        at: i.resolvedAt,
                        event: "up",
                        monitorId: i.monitorId,
                        monitor: i.monitorName,
                        detail: "",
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

    /** The organization's status pages, oldest first. */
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

    /** What a badge shows for the monitor that holds this token, or null when no monitor does (badges off, or never on). */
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
                state: inMaintenance(ws, m.id, now) ? "maintenance" : m.paused ? "paused" : m.state,
                uptime24h: uptimePct(Number(day.up), Number(day.total)),
                uptime7d: uptimePct(week.up, week.total),
                uptime30d: uptimePct(month.up, month.total),
                avgLatencyMs: day.latency === null ? null : Math.round(Number(day.latency)),
            };
        });

    /**
     * What a page says about itself, for its feed: the page's own row, its posts and the incidents of its monitors
     * (named as the page names them, without the error text) from the last 14 days. Null for no such page.
     */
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
            const list = names.size
                ? ((yield* q(() =>
                      db
                          .select()
                          .from(incidents)
                          .where(
                              and(
                                  inArray(incidents.monitorId, [...names.keys()]),
                                  or(isNull(incidents.resolvedAt), gte(incidents.startedAt, since)),
                              ),
                          )
                          .orderBy(desc(incidents.startedAt))
                          .limit(50),
                  )) as (typeof incidents.$inferSelect)[])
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
                            : `Resolved after ${Math.max(1, Math.round((i.resolvedAt - i.startedAt) / 60_000))} min.`,
                    at: i.startedAt,
                })),
            ].sort((a, b) => b.at - a.at);
            return { page, items: items.slice(0, 50) };
        });

    return { overview, detail, publicPage, one, incidentList, changes, pageList, badge, feed };
}
