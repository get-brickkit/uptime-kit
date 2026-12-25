import * as Brick from "@brickkit/core";
import {
    and,
    asc,
    eq,
    exists,
    gt,
    gte,
    inArray,
    isNotNull,
    isNull,
    lt,
    lte,
    sql,
} from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
    isLocated,
    SERVER_LOCATION,
    SERVER_NAME,
    type LocationStatus,
} from "../web/shared/locations";
import { timingOf } from "../web/shared/timing";
import { isNoVote, type MonitorRow, type Outcome, type Target } from "./check";
import type { uptimeEvents } from "./events";
import type { LastFailure } from "./last-failure";
import { DAY_MS, isDue, retryWait, storable } from "./logic";
import { PROTOCOL, Result, SyncRequest, type Job, type SyncResponse } from "./protocol";
import { organization } from "./auth-schema";
import { channels, checks, locationChecks, locations, monitors } from "./schema";
import { hashToken } from "./tokens";
import { countVotes, decide } from "./votes";

/** After a check's own timeout, for a worker to take the job and send the result. */
const GRACE_MS = 10_000;
/** How long "Check now" waits for the other locations. Bun drops a silent request after 10 seconds. */
const CHECK_NOW_WAIT_MS = 8_000;
const POLL_MS = 2_000;
export const OFFLINE_AFTER_MS = (Number(process.env.WAKEBIRD_OFFLINE_AFTER_SEC) || 60) * 1000;
// A server that was away heard nobody: silence counts from when it started.
const bootedAt = Date.now();

export const serverRowId = (orgId: string) => `server:${orgId}`;

export function statusOfLocation(
    l: { protocol: number | null; lastSeenAt: number | null; offlineSince: number | null },
    now: number,
): LocationStatus {
    if (l.protocol !== null && l.protocol !== PROTOCOL) return "upgrade";
    if (l.lastSeenAt === null) return "waiting";
    return l.offlineSince !== null || now - Math.max(l.lastSeenAt, bootedAt) > OFFLINE_AFTER_MS
        ? "offline"
        : "online";
}

export interface LocationView {
    id: string;
    name: string;
    builtin: boolean;
    status: LocationStatus;
    lastSeenAt: number | null;
    channelId: string | null;
    lastFailure: LastFailure | null;
}

/** A team's locations, the server's own first. No token, nor its hash. */
export async function locationsOf(db: any, orgId: string, now: number): Promise<LocationView[]> {
    const rows = (await db
        .select()
        .from(locations)
        .where(eq(locations.orgId, orgId))
        .orderBy(asc(locations.createdAt), asc(locations.id))) as (typeof locations.$inferSelect)[];
    return [
        {
            id: SERVER_LOCATION,
            name: rows.find((r) => r.tokenHash === null)?.name ?? SERVER_NAME,
            builtin: true,
            status: "online",
            lastSeenAt: null,
            channelId: null,
            lastFailure: null,
        },
        ...rows
            .filter((r) => r.tokenHash !== null)
            .map((r) => ({
                id: r.id,
                name: r.name,
                builtin: false,
                status: statusOfLocation(r, now),
                lastSeenAt: r.lastSeenAt,
                channelId: r.channelId,
                lastFailure: r.lastFailure,
            })),
    ];
}

export const onlineIds = (list: readonly LocationView[]) =>
    new Set(list.filter((l) => l.status === "online").map((l) => l.id));

/** So many tries that nobody answered, or intervals without an answer, and a monitor counts as not checked. */
const LOST_AFTER = 3;
const LOST_MS = 180_000;

/**
 * True when nothing checks a monitor that should be checked: no chosen location is there, or none has answered for
 * three tries or three intervals. With a long interval the tries come first: they are 5 minutes apart at most. Its state
 * is then the last one seen, and must not pass for news.
 */
export function unchecked(
    m: Pick<
        MonitorRow,
        | "paused"
        | "locationIds"
        | "intervalSec"
        | "lastCheckedAt"
        | "undecidedAt"
        | "createdAt"
        | "unanswered"
    >,
    online: ReadonlySet<string>,
    now: number,
): boolean {
    if (!isLocated(m) || m.paused) return false;
    if (!m.locationIds.some((id) => online.has(id))) return true;
    const silentMs = now - Math.max(m.lastCheckedAt ?? m.createdAt, m.undecidedAt ?? 0);
    return (
        silentMs > LOST_MS &&
        (m.unanswered >= LOST_AFTER || silentMs > LOST_AFTER * m.intervalSec * 1000)
    );
}

/** The locations where the last thing that came of a monitor's check is that it crashed. */
export const brokenAt = (m: Pick<MonitorRow, "locationIds" | "broken">) =>
    m.locationIds.flatMap((id) => {
        const at = m.broken[id];
        return at === undefined ? [] : [{ id, at }];
    });

/** When a location last answered for it. */
const heardAt = (m: MonitorRow) => Math.max(m.lastCheckedAt ?? 0, m.undecidedAt ?? 0);
/** Where its check crashed since then. */
const brokenSince = (m: MonitorRow) => brokenAt(m).filter(({ at }) => at > heardAt(m));

/** A channel, or the owners, hear at most this often that checks crash, however many monitors have it. */
const BROKEN_NOTICE_MS = 3_600_000;

/** The longest wait after a round that nobody answered: a location may only have restarted. */
const ASK_AGAIN_SEC = 300;

/**
 * Due for a round. An undecided one is asked again like a failed check, and at least once a minute. Between rounds
 * `roundDeadline` is the time of a last round that nobody answered. It was no check, so the next one comes after the
 * interval or `ASK_AGAIN_SEC`, whichever is shorter.
 */
export const roundDue = (m: MonitorRow, now: number): boolean => {
    if (m.roundAt !== null) return false;
    if (m.undecidedAt !== null)
        return (
            !m.paused &&
            now - Math.max(m.undecidedAt, m.roundDeadline ?? 0) >= Math.min(retryWait(m), 60_000)
        );
    if (m.roundDeadline === null) return isDue(m, now);
    return isDue(
        {
            ...m,
            lastCheckedAt: m.roundDeadline,
            intervalSec: Math.min(m.intervalSec, ASK_AGAIN_SEC),
            retryIntervalSec: Math.min(m.retryIntervalSec, ASK_AGAIN_SEC),
        },
        now,
    );
};

const outcomeOf = (row: typeof locationChecks.$inferSelect): Outcome => ({
    ok: row.ok === true,
    status: row.status,
    latencyMs: row.latencyMs ?? 0,
    certDaysLeft: row.certDaysLeft,
    error: row.error,
    timing: timingOf((part) => row[part]),
});

/** A certificate may be valid until the year 9999, or have ended before computers. */
const clamp = (days: number) => Math.max(-1_000_000, Math.min(1_000_000, days));

/** What a location sent, as columns. A worker is not trusted with the database's limits. */
const columnsOf = (r: Outcome | Result) => ({
    ok: r.ok,
    status: r.status,
    latencyMs: r.latencyMs,
    certDaysLeft: r.certDaysLeft === null ? null : clamp(r.certDaysLeft),
    error: r.error === null ? null : storable(r.error.slice(0, 200)),
    ...timingOf((part) => {
        const ms = r.timing?.[part];
        return typeof ms === "number" && ms >= 0 && ms <= 3_600_000 ? ms : null;
    }),
});

const jobOf = (lease: string, m: MonitorRow): Job => ({
    lease,
    monitor: {
        type: m.type,
        url: m.url,
        host: m.host,
        port: m.port,
        timeoutMs: m.timeoutMs,
        acceptedStatus: m.acceptedStatus,
        method: m.method,
        headers: m.headers,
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
        keyword: m.keyword,
        keywordMode: m.keywordMode,
        certWarnDays: m.certWarnDays,
        intervalSec: m.intervalSec,
    },
});

export type SyncAnswer =
    | { status: 200; body: SyncResponse }
    | { status: 400 | 401 | 426; body: { error: string; message: string } };

const refused = (status: 400 | 401 | 426, error: string, message: string): SyncAnswer => ({
    status,
    body: { error, message },
});

/**
 * A due monitor opens a round: one row per location that is there. The server fills its own, workers take theirs and
 * fill them, and the closed round is recorded as one check.
 */
export function createRounds<J, E, R>(deps: {
    db: any;
    brickDb: Effect.Effect<any, never, Brick.DatabaseService<any>>;
    events: Brick.EventRefs<typeof uptimeEvents>;
    judge: (m: Target) => Effect.Effect<Outcome, never, J>;
    record: (m: MonitorRow, outcome: Outcome, now: number) => Effect.Effect<Outcome, E, R>;
}) {
    const { db, brickDb, events, judge, record } = deps;
    const q = <A>(run: () => PromiseLike<A>) => Effect.tryPromise(run);
    const list = (orgId: string, now: number) => q(() => locationsOf(db, orgId, now));

    /**
     * Ends the round once every location that was asked answered, or at once with `force`, and records its verdict
     * if there is one. The monitor row is locked, so one caller does it.
     */
    const close = (monitorId: string, roundAt: number, force = false) =>
        Effect.gen(function* () {
            const ofRound = and(
                eq(locationChecks.monitorId, monitorId),
                eq(locationChecks.roundAt, roundAt),
            );
            const verdict = yield* q(() =>
                db.transaction(async (tx: any) => {
                    const [m] = (await tx
                        .select()
                        .from(monitors)
                        .where(and(eq(monitors.id, monitorId), eq(monitors.roundAt, roundAt)))
                        .for("update")) as MonitorRow[];
                    if (!m) return null;
                    const rows = (await tx
                        .select()
                        .from(locationChecks)
                        .where(ofRound)
                        .for("update")) as (typeof locationChecks.$inferSelect)[];
                    if (!force && rows.some((r) => r.reportedAt === null)) return null;
                    await tx
                        .delete(locationChecks)
                        .where(and(ofRound, isNull(locationChecks.reportedAt)));
                    const answers = new Map(
                        rows.filter((r) => r.reportedAt !== null).map((r) => [r.locationId, r]),
                    );
                    const { votes, silent } = countVotes(
                        m.locationIds,
                        m.votes,
                        new Set(answers.keys()),
                        roundAt,
                        bootedAt,
                    );
                    // An answer ends it, silence does not.
                    const broken = Object.fromEntries(
                        brokenAt(m).flatMap(({ id, at }) => (answers.has(id) ? [] : [[id, at]])),
                    );
                    const names = new Map(
                        (await locationsOf(tx, m.orgId, roundAt)).map((l) => [l.id, l.name]),
                    );
                    const nameOf = (id: string) => names.get(id) ?? id;
                    const { outcome, ...undecided } = decide(
                        m,
                        m.locationIds.flatMap((id) => {
                            const row = answers.get(id);
                            return row ? [{ name: nameOf(id), outcome: outcomeOf(row) }] : [];
                        }),
                        silent.map(nameOf),
                        roundAt,
                        bootedAt,
                    );
                    await tx
                        .update(monitors)
                        .set({
                            roundAt: null,
                            roundDeadline: answers.size === 0 ? roundAt : null,
                            unanswered: answers.size === 0 ? m.unanswered + 1 : 0,
                            broken,
                            votes,
                            ...undecided,
                            // Not due again while the result is being saved, which sets the round's own time.
                            ...(outcome
                                ? {
                                      lastCheckedAt: sql`greatest(${monitors.lastCheckedAt}, ${roundAt - 1}::bigint)`,
                                  }
                                : {}),
                        })
                        .where(eq(monitors.id, monitorId));
                    return outcome && { m, outcome };
                }),
            ) as Effect.Effect<{ m: MonitorRow; outcome: Outcome } | null>;
            if (verdict) yield* record(verdict.m, verdict.outcome, roundAt);
        });

    /** Fills a lease. A late, repeated or foreign result finds no row to fill and changes nothing. */
    const accept = (locationId: string, lease: string, result: Outcome | Result, now: number) =>
        q(async () => {
            const [row] = await db
                .update(locationChecks)
                .set({ ...columnsOf(result), reportedAt: now })
                .where(
                    and(
                        eq(locationChecks.id, lease),
                        eq(locationChecks.locationId, locationId),
                        isNotNull(locationChecks.leasedAt),
                        isNull(locationChecks.reportedAt),
                        exists(
                            db
                                .select({ id: monitors.id })
                                .from(monitors)
                                .where(
                                    and(
                                        eq(monitors.id, locationChecks.monitorId),
                                        eq(monitors.roundAt, locationChecks.roundAt),
                                        gte(monitors.roundDeadline, now),
                                    ),
                                ),
                        ),
                    ),
                )
                .returning({
                    monitorId: locationChecks.monitorId,
                    roundAt: locationChecks.roundAt,
                });
            return row as { monitorId: string; roundAt: number } | undefined;
        });

    /** A location's word that the check crashed there: no answer, so it leaves the round like a silent one. */
    const crashed = (l: { id: string; name: string }, lease: string, now: number) =>
        Effect.gen(function* () {
            const row = yield* q(() =>
                db.transaction(async (tx: any) => {
                    const mine = and(
                        eq(locationChecks.id, lease),
                        eq(locationChecks.locationId, l.id),
                        isNotNull(locationChecks.leasedAt),
                        isNull(locationChecks.reportedAt),
                    );
                    const [seen] = await tx.select().from(locationChecks).where(mine);
                    if (!seen) return null;
                    // The monitor first, as `close` does.
                    const [m] = (await tx
                        .select()
                        .from(monitors)
                        .where(
                            and(
                                eq(monitors.id, seen.monitorId),
                                eq(monitors.roundAt, seen.roundAt),
                                gte(monitors.roundDeadline, now),
                            ),
                        )
                        .for("update")) as MonitorRow[];
                    if (!m) return null;
                    const left = await tx
                        .delete(locationChecks)
                        .where(mine)
                        .returning({ id: locationChecks.id });
                    if (left.length === 0) return null;
                    await tx
                        .update(monitors)
                        .set({ broken: { ...m.broken, [l.id]: seen.roundAt } })
                        .where(eq(monitors.id, m.id));
                    return seen as { monitorId: string; roundAt: number };
                }),
            ) as Effect.Effect<{ monitorId: string; roundAt: number } | null>;
            if (!row) return;
            yield* close(row.monitorId, row.roundAt);
        });

    const start = (m: MonitorRow, asked = Date.now()) =>
        Effect.gen(function* () {
            // A sweep keeps the time it began at, and slow probes can hold this monitor up for minutes.
            const now = Math.max(asked, Date.now());
            const online = onlineIds(yield* list(m.orgId, now));
            const voters = m.locationIds.filter((id) => online.has(id));
            if (voters.length === 0) return "nobody" as const;
            const leases = yield* q(() =>
                db.transaction(async (tx: any) => {
                    const opened = await tx
                        .update(monitors)
                        .set({ roundAt: now, roundDeadline: now + m.timeoutMs + GRACE_MS })
                        .where(and(eq(monitors.id, m.id), isNull(monitors.roundAt)))
                        .returning({ id: monitors.id });
                    if (opened.length === 0) return null;
                    return tx
                        .insert(locationChecks)
                        .values(
                            voters.map((locationId) => ({
                                monitorId: m.id,
                                locationId,
                                roundAt: now,
                                leasedAt: locationId === SERVER_LOCATION ? now : null,
                            })),
                        )
                        .returning({
                            id: locationChecks.id,
                            locationId: locationChecks.locationId,
                        });
                }),
            ) as Effect.Effect<{ id: string; locationId: string }[] | null>;
            if (!leases) return "busy" as const;
            const own = leases.find((l) => l.locationId === SERVER_LOCATION);
            if (own) {
                const outcome = yield* judge(m);
                if (yield* accept(SERVER_LOCATION, own.id, outcome, Date.now()))
                    yield* close(m.id, now);
            }
            return now;
        });

    const checkNow = (m: MonitorRow) =>
        Effect.gen(function* () {
            const until = Date.now() + CHECK_NOW_WAIT_MS;
            const started = m.roundAt ?? (yield* start(m));
            if (started === "nobody") return "nobody" as const;
            const roundAt =
                started === "busy"
                    ? yield* q(async () => {
                          const [row] = await db
                              .select({ at: monitors.roundAt, last: monitors.lastCheckedAt })
                              .from(monitors)
                              .where(eq(monitors.id, m.id));
                          return (row?.at ?? row?.last ?? 0) as number;
                      })
                    : started;
            for (;;) {
                const [now] = yield* q(
                    () =>
                        db.select().from(monitors).where(eq(monitors.id, m.id)) as Promise<
                            MonitorRow[]
                        >,
                );
                if (!now) return "waiting" as const;
                if (now.undecidedAt !== null && now.undecidedAt >= roundAt)
                    return "undecided" as const;
                // The check is saved just before the monitor's new state: the answer waits for both. Not `eq`: a
                // round being saved has set the monitor just before its own time.
                const [row] = yield* q(
                    () =>
                        db
                            .select()
                            .from(checks)
                            .where(
                                and(
                                    eq(checks.monitorId, m.id),
                                    gte(checks.checkedAt, roundAt),
                                    lte(checks.checkedAt, now.lastCheckedAt ?? 0),
                                ),
                            )
                            .orderBy(asc(checks.checkedAt))
                            .limit(1) as Promise<(typeof checks.$inferSelect)[]>,
                );
                if (row) return row;
                // Closed, and nobody answered it: a verdict that is still being saved leaves no deadline.
                if (
                    now.roundAt === null &&
                    (now.roundDeadline ?? 0) >= roundAt &&
                    brokenAt(now).some(({ at }) => at >= roundAt)
                )
                    return "broken" as const;
                if (Date.now() >= until) return "waiting" as const;
                yield* Effect.sleep(200);
            }
        });

    const closeExpired = (now: number) =>
        Effect.gen(function* () {
            const due = yield* q(
                () =>
                    db
                        .select({ id: monitors.id, roundAt: monitors.roundAt })
                        .from(monitors)
                        .where(
                            and(isNotNull(monitors.roundAt), lt(monitors.roundDeadline, now)),
                        ) as Promise<{ id: string; roundAt: number }[]>,
            );
            yield* Effect.forEach(due, (m) => close(m.id, m.roundAt, true), { concurrency: 8 });
        });

    /** One event per outage, saved in the same transaction as the mark that keeps it to one. */
    const detectOffline = (now: number) =>
        Effect.gen(function* () {
            if (now - bootedAt < OFFLINE_AFTER_MS) return;
            const silent = and(
                isNull(locations.offlineSince),
                lt(locations.lastSeenAt, now - OFFLINE_AFTER_MS),
            );
            const gone = yield* q(
                () =>
                    db.select().from(locations).where(silent) as Promise<
                        (typeof locations.$inferSelect)[]
                    >,
            );
            for (const l of gone)
                yield* Brick.runInTransaction(yield* brickDb, (tx: any) =>
                    Effect.gen(function* () {
                        const marked = yield* tx
                            .update(locations)
                            .set({ offlineSince: now })
                            .where(and(eq(locations.id, l.id), silent))
                            .returning({ id: locations.id }) as Effect.Effect<unknown[], Error>;
                        if (marked.length === 0) return;
                        yield* Brick.emitEvent(events.locationOffline, {
                            orgId: l.orgId,
                            locationId: l.id,
                            name: l.name,
                            since: l.lastSeenAt!,
                            at: now,
                            upgrade: l.protocol !== PROTOCOL,
                        });
                    }),
                );
        });

    /**
     * Tells of the monitors that nothing checks because the check crashes: once for each until it is checked again.
     * Each channel of the locations gets a message of its own, and the owners get one for the locations without. Those that
     * follow within the hour wait, and are told together.
     */
    const detectBroken = (now: number) =>
        Effect.gen(function* () {
            const lost = yield* q(
                () =>
                    db
                        .select()
                        .from(monitors)
                        .where(
                            and(eq(monitors.paused, false), gte(monitors.unanswered, LOST_AFTER)),
                        ) as Promise<MonitorRow[]>,
            );
            const broke = lost.filter((m) => brokenSince(m).length > 0);
            for (const [orgId, found] of Map.groupBy(broke, (m) => m.orgId)) {
                const all = yield* list(orgId, now);
                const online = onlineIds(all);
                const mine = found.filter((m) => unchecked(m, online, now));
                if (mine.length === 0) continue;
                const known = yield* q(
                    () =>
                        db
                            .select({ id: channels.id })
                            .from(channels)
                            .where(eq(channels.orgId, orgId)) as Promise<{ id: string }[]>,
                );
                // The owners are told for a channel that was deleted, as for none.
                const groups = Map.groupBy(
                    all.filter((l) => !l.builtin),
                    (l) => known.find((c) => c.id === l.channelId)?.id ?? null,
                );
                yield* Brick.runInTransaction(yield* brickDb, (tx: any) =>
                    Effect.gen(function* () {
                        // Locked, so that of two sweeps at once the second reads what the first has told.
                        yield* tx
                            .select({ id: organization.id })
                            .from(organization)
                            .where(eq(organization.id, orgId))
                            .for("update") as Effect.Effect<unknown, Error>;
                        const marks = yield* tx
                            .select({ id: monitors.id, told: monitors.brokenTold })
                            .from(monitors)
                            .where(eq(monitors.orgId, orgId)) as Effect.Effect<
                            { id: string; told: MonitorRow["brokenTold"] }[],
                            Error
                        >;
                        for (const group of groups.values()) {
                            const lastTold = new Map(
                                marks.map(({ id, told }) => [
                                    id,
                                    Math.max(0, ...group.map((l) => told[l.id] ?? 0)),
                                ]),
                            );
                            if (now - Math.max(0, ...lastTold.values()) < BROKEN_NOTICE_MS)
                                continue;
                            const news = mine.filter(
                                (m) =>
                                    brokenSince(m).some((b) => group.some((l) => l.id === b.id)) &&
                                    (lastTold.get(m.id) ?? 0) <= heardAt(m),
                            );
                            const places = new Set(
                                news.flatMap((m) => brokenSince(m).map(({ id }) => id)),
                            );
                            const first = group.find((l) => places.has(l.id));
                            if (!first) continue;
                            const told = Object.fromEntries(group.map((l) => [l.id, now]));
                            yield* tx
                                .update(monitors)
                                .set({
                                    brokenTold: sql`${monitors.brokenTold} || ${JSON.stringify(told)}::text::jsonb`,
                                })
                                .where(
                                    inArray(
                                        monitors.id,
                                        news.map((m) => m.id),
                                    ),
                                ) as Effect.Effect<unknown, Error>;
                            yield* Brick.emitEvent(events.checksBroken, {
                                orgId,
                                locationId: first.id,
                                name: first.name,
                                monitors: news.map((m) => m.name),
                                locations: all.filter((l) => places.has(l.id)).map((l) => l.name),
                                at: now,
                            });
                        }
                    }),
                );
            }
        });

    const sweep = (now = Date.now()) =>
        Effect.gen(function* () {
            yield* closeExpired(now);
            yield* detectOffline(now);
            yield* detectBroken(now);
        });

    const lease = (l: typeof locations.$inferSelect, slots: number, now: number) =>
        q(async (): Promise<Job[]> => {
            if (slots === 0) return [];
            const open = (await db
                .select({ lease: locationChecks.id, monitor: monitors })
                .from(locationChecks)
                .innerJoin(
                    monitors,
                    and(
                        eq(monitors.id, locationChecks.monitorId),
                        eq(monitors.roundAt, locationChecks.roundAt),
                    ),
                )
                .where(
                    and(
                        eq(locationChecks.locationId, l.id),
                        isNull(locationChecks.leasedAt),
                        eq(monitors.orgId, l.orgId),
                        gt(monitors.roundDeadline, now),
                    ),
                )
                .orderBy(asc(locationChecks.roundAt))
                .limit(slots)) as { lease: string; monitor: MonitorRow }[];
            if (open.length === 0) return [];
            // Two processes may share a token: a job goes to the one that marks it.
            const taken = new Set(
                (
                    (await db
                        .update(locationChecks)
                        .set({ leasedAt: now })
                        .where(
                            and(
                                inArray(
                                    locationChecks.id,
                                    open.map((o) => o.lease),
                                ),
                                isNull(locationChecks.leasedAt),
                            ),
                        )
                        .returning({ id: locationChecks.id })) as { id: string }[]
                ).map((r) => r.id),
            );
            return open.filter((o) => taken.has(o.lease)).map((o) => jobOf(o.lease, o.monitor));
        });

    const sync = (token: string | null, body: unknown, now = Date.now()) =>
        Effect.gen(function* () {
            const [l] = yield* q(
                () =>
                    (token
                        ? db
                              .select()
                              .from(locations)
                              .where(eq(locations.tokenHash, hashToken(token)))
                        : Promise.resolve([])) as Promise<(typeof locations.$inferSelect)[]>,
            );
            if (!l)
                return refused(
                    401,
                    "unauthorized",
                    "This token is not known: was the location removed?",
                );
            const said = (body as { protocol?: unknown } | null)?.protocol;
            // Kept in an integer column, so anything else counts as no version.
            const spoken =
                Number.isInteger(said) && Math.abs(said as number) < 2 ** 31 ? (said as number) : 0;
            if (spoken !== PROTOCOL) {
                yield* q(() =>
                    db.update(locations).set({ protocol: spoken }).where(eq(locations.id, l.id)),
                );
                return refused(
                    426,
                    "upgrade_required",
                    spoken < PROTOCOL
                        ? "This worker is older than the server. Upgrade it: run the same image version as the server."
                        : "This worker is newer than the server. Upgrade the server, or run its image version here.",
                );
            }
            const request = yield* Schema.decodeUnknownEffect(SyncRequest)(body).pipe(
                Effect.orElseSucceed(() => null),
            );
            if (!request) return refused(400, "bad_request", "The request has the wrong shape");

            const heard = { lastSeenAt: now, protocol: PROTOCOL, offlineSince: null };
            const known = yield* q(
                () =>
                    db
                        .update(locations)
                        .set(heard)
                        .where(and(eq(locations.id, l.id), isNull(locations.offlineSince)))
                        .returning({ id: locations.id }) as Promise<unknown[]>,
            );
            if (known.length === 0)
                yield* Brick.runInTransaction(yield* brickDb, (tx: any) =>
                    Effect.gen(function* () {
                        // Locked: two processes may share the token, and one of them tells.
                        const [marked] = yield* tx
                            .select({ since: locations.offlineSince })
                            .from(locations)
                            .where(and(eq(locations.id, l.id), isNotNull(locations.offlineSince)))
                            .for("update") as Effect.Effect<{ since: number }[], Error>;
                        if (!marked) return;
                        yield* tx
                            .update(locations)
                            .set(heard)
                            .where(eq(locations.id, l.id)) as Effect.Effect<unknown, Error>;
                        yield* Brick.emitEvent(events.locationOnline, {
                            orgId: l.orgId,
                            locationId: l.id,
                            name: l.name,
                            since: marked.since,
                            at: now,
                        });
                    }),
                );
            for (const sent of request.results) {
                // Refused alone: the others of this call are good.
                const result = yield* Schema.decodeUnknownEffect(Result)(sent).pipe(
                    Effect.orElseSucceed(() => null),
                );
                if (!result) {
                    console.warn(`[uptime] ${l.name} sent a result of the wrong shape`);
                    continue;
                }
                // A worker of 0.2.0 sends the crash of a check as a failure. It says nothing about the site.
                if (isNoVote(result)) {
                    console.warn(
                        `[uptime] A check broke at ${l.name}: ${JSON.stringify(result.error!.slice(0, 200))}`,
                    );
                    yield* crashed(l, result.lease, now);
                    continue;
                }
                const filled = yield* accept(l.id, result.lease, result, now);
                if (filled) yield* close(filled.monitorId, filled.roundAt);
            }
            for (const lease of request.broken ?? []) yield* crashed(l, lease, now);
            const jobs = yield* lease(l, request.slots, now);
            return { status: 200, body: { jobs, waitMs: POLL_MS } } as SyncAnswer;
        });

    /** Only the last day of each location is shown. */
    const prune = (now = Date.now()) =>
        q(() => db.delete(locationChecks).where(lt(locationChecks.roundAt, now - DAY_MS)));

    return { start, checkNow, sweep, sync, prune };
}
