import * as Brick from "@brickkit/core";
import { and, desc, eq, isNull, lt, notLike, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import { isFraming } from "../web/shared/address";
import { isLocated } from "../web/shared/locations";
import type { Timing } from "../web/shared/timing";
import type { uptimeEvents } from "./events";
import {
    DAY_MS,
    PUSH_GRACE_SEC,
    errorMessage,
    inMaintenance,
    isDue,
    jsonQueryError,
    nextState,
    pushOverdue,
    reminderDue,
    statusAccepted,
    storable,
    utcDay,
    type Window,
} from "./logic";
import { Probe, ProbeFailed } from "./probe";
import { createRounds, roundDue } from "./rounds";
import {
    checks,
    dailyStats,
    incidents,
    maintenance,
    monitorAlerts,
    monitors,
    notificationLog,
    statusSubscribers,
} from "./schema";
import { CONFIRM_TTL_MS } from "./subscribers";
import { reasonOf, type Alert, type Verdict } from "./alertmanager";
import {
    applyCall,
    dropSilent,
    droppedNote,
    firingAlerts,
    matchCall,
    MAX_NOTE,
    openHeld,
    rematch,
    storeVerdicts,
    type Rematched,
} from "./alerts";
import { verdict } from "./status-page";
import { isUnreadable, UNREADABLE } from "../web/shared/status-page";
import { MONITOR_KINDS, unhandled } from "../web/shared/monitor-types";

export type MonitorRow = typeof monitors.$inferSelect;

export interface Outcome {
    ok: boolean;
    status: number | null;
    latencyMs: number;
    certDaysLeft: number | null;
    error: string | null;
    timing?: Timing | null;
    /** When a status page gave the answer this goes by. Monitors share it, and each counts it once. */
    askedAt?: number;
    /** Nothing that was read of the page can have ended an outage it reported. */
    silent?: boolean;
}

const failed = (error: string): Outcome => ({
    ok: false,
    status: null,
    latencyMs: 0,
    certDaysLeft: null,
    error,
});

const tlsTarget = (url: string) => {
    const parsed = new URL(url);
    return { host: parsed.hostname, port: Number(parsed.port) || 443 };
};

export type Target = Pick<
    MonitorRow,
    | "type"
    | "url"
    | "host"
    | "port"
    | "timeoutMs"
    | "acceptedStatus"
    | "method"
    | "headers"
    | "body"
    | "ignoreTls"
    | "followRedirects"
    | "invert"
    | "maxResponseMs"
    | "jsonPath"
    | "jsonOp"
    | "jsonExpected"
    | "dnsType"
    | "dnsServer"
    | "keyword"
    | "keywordMode"
    | "certWarnDays"
    | "intervalSec"
    | "orgId"
    | "components"
    | "degradedIsDown"
>;

const keywordError = (m: Pick<Target, "keyword" | "keywordMode">, text: string) => {
    if (m.keyword === "") return null;
    const found = text.includes(m.keyword);
    if (m.keywordMode === "include" && !found) return `keyword "${m.keyword}" not found`;
    if (m.keywordMode === "exclude" && found) return `keyword "${m.keyword}" found`;
    return null;
};

const answered = (
    m: Target,
    seen: { status?: number; latencyMs: number; timing?: Timing | null },
    fault: string | null,
): Outcome => {
    const error =
        fault ??
        (m.maxResponseMs > 0 && seen.latencyMs > m.maxResponseMs
            ? `responded in ${seen.latencyMs} ms, over the limit of ${m.maxResponseMs} ms`
            : null);
    return {
        ok: error === null,
        status: seen.status ?? null,
        latencyMs: seen.latencyMs,
        certDaysLeft: null,
        error,
        timing: seen.timing,
    };
};

const upsideDown = (o: Outcome): Outcome =>
    o.ok
        ? { ...o, ok: false, error: "up, but the monitor expects it to be down" }
        : { ...o, ok: true, error: null };

/** Judges what a site answered. */
type Reading = () => Outcome | Promise<Outcome>;

/** Asks the site. What it answered is only looked at in the `Reading`, which `examine` runs under its guard. */
const ask = (m: Target, now: number): Effect.Effect<Reading, ProbeFailed, Probe> =>
    Effect.gen(function* () {
        const probe = yield* Probe;
        switch (m.type) {
            case "tcp": {
                const seen = yield* probe.tcp({
                    host: m.host,
                    port: m.port,
                    timeoutMs: m.timeoutMs,
                });
                return () => answered(m, seen, null);
            }
            case "ping": {
                const seen = yield* probe.ping({ host: m.host, timeoutMs: m.timeoutMs });
                return () => answered(m, seen, null);
            }
            case "websocket": {
                const seen = yield* probe.websocket({
                    url: m.url,
                    timeoutMs: m.timeoutMs,
                    ignoreTls: m.ignoreTls,
                });
                return () => answered(m, seen, null);
            }
            case "dns": {
                const seen = yield* probe.dns({
                    host: m.host,
                    type: m.dnsType,
                    server: m.dnsServer,
                    timeoutMs: m.timeoutMs,
                });
                return () => answered(m, seen, keywordError(m, seen.records.join("\n")));
            }
            case "cert": {
                const seen = yield* probe.cert({ ...tlsTarget(m.url), timeoutMs: m.timeoutMs });
                return () => {
                    const low = seen.daysLeft < m.certWarnDays;
                    return {
                        ok: !low,
                        status: null,
                        latencyMs: seen.latencyMs,
                        certDaysLeft: seen.daysLeft,
                        error: !low
                            ? null
                            : seen.daysLeft < 0
                              ? "certificate has expired"
                              : `certificate expires in ${seen.daysLeft} days (warns under ${m.certWarnDays})`,
                    };
                };
            }
            case "push":
                return () => failed(`no heartbeat in ${m.intervalSec + PUSH_GRACE_SEC} seconds`);
            case "statuspage": {
                const look = yield* probe.statusPage({
                    team: m.orgId,
                    url: m.url,
                    timeoutMs: m.timeoutMs,
                    now,
                });
                // Only the server reads pages, so a crash here is not silent, and it is no answer to quote later.
                const error = "error" in look ? null : verdict(look.page, m);
                return () =>
                    "error" in look
                        ? {
                              ...failed(`${UNREADABLE}: ${look.error}`),
                              askedAt: look.at,
                              silent: true,
                          }
                        : {
                              ...failed(""),
                              ok: error === null,
                              latencyMs: look.latencyMs,
                              error,
                              askedAt: look.at,
                              // It has incidents and does not say which, so none of them has ended.
                              silent:
                                  isUnreadable(error) &&
                                  m.components.length === 0 &&
                                  look.page.hidesIncidents,
                          };
            }
            case "alertmanager":
                return yield* Effect.die(new Error("An Alertmanager monitor is not probed"));
            case "http": {
                const seen = yield* probe.http({
                    url: m.url,
                    timeoutMs: m.timeoutMs,
                    wantBody: m.keyword !== "" || m.jsonPath !== "",
                    method: m.method,
                    // A monitor saved before these were refused is still checked, without them.
                    headers: Object.fromEntries(
                        m.headers.filter((h) => !isFraming(h.name)).map((h) => [h.name, h.value]),
                    ),
                    body: m.body,
                    ignoreTls: m.ignoreTls,
                    followRedirects: m.followRedirects,
                });
                return async () => {
                    const fault = !statusAccepted(m.acceptedStatus, seen.status)
                        ? `status ${seen.status} is outside ${m.acceptedStatus}`
                        : (keywordError(m, seen.body) ??
                          (m.jsonPath === ""
                              ? null
                              : await jsonQueryError(
                                    seen.body,
                                    m.jsonPath,
                                    m.jsonOp,
                                    m.jsonExpected,
                                )));
                    return answered(m, seen, fault);
                };
            }
            default:
                return unhandled(m.type);
        }
    });

const BROKE = "the check broke: ";
/** How a worker of 0.2.0 reports an answer that is nested too deep. The site sent it, so it is a failure. */
const TOO_DEEP = `${BROKE}Maximum call stack size exceeded`;
/** Whether this is the word of a check that crashed, and not of what it looked at. */
export const isBroken = (o: Pick<Outcome, "ok" | "error">): boolean =>
    !o.ok && (o.error?.startsWith(BROKE) ?? false);

/** Whether a location could not check, and so has no vote. */
export const isNoVote = (o: Pick<Outcome, "ok" | "error">): boolean =>
    isBroken(o) && !o.error!.startsWith(TOO_DEEP);

/**
 * What a check saw. It dies only of a fault of Wakebird's own, before a site has answered. An answer that cannot be
 * judged is a failure, or a site could switch off its own alerts. That is so for an inverted monitor too: nobody knows
 * whether such an answer is a good one.
 */
export const examine = (m: Target, now = Date.now()): Effect.Effect<Outcome, never, Probe> => {
    const turned = (o: Outcome) =>
        m.invert && MONITOR_KINDS[m.type].source === "probe" ? upsideDown(o) : o;
    return ask(m, now).pipe(
        Effect.flatMap((read) =>
            Effect.promise(async () => {
                try {
                    return turned(await read());
                } catch (cause) {
                    return failed(`the answer cannot be checked: ${errorMessage(cause)}`);
                }
            }),
        ),
        Effect.catchTag("ProbeFailed", (e: ProbeFailed) =>
            Effect.succeed(turned(failed(e.reason))),
        ),
    );
};

/** As `examine`, but a check that crashes is a failure, so that it does not stop in silence. */
export const judge = (m: Target, now = Date.now()): Effect.Effect<Outcome, never, Probe> =>
    examine(m, now).pipe(
        Effect.catchDefect((defect) => Effect.succeed(failed(BROKE + errorMessage(defect)))),
    );

const isCheckDue = (m: MonitorRow, now: number): boolean => {
    const { source } = MONITOR_KINDS[m.type];
    switch (source) {
        case "probe":
        case "page":
            return isDue(m, now);
        case "heartbeat":
            return pushOverdue(m, now);
        // Nothing is asked of Alertmanager: what it last said is written down on the usual rhythm. Until it
        // first calls there is nothing to write, and the monitor waits as a new one does.
        case "alerts":
            return m.alertLastCallAt !== null && isDue(m, now);
        default:
            return unhandled(source);
    }
};

/** "Cannot read the status page" is what Wakebird says of a page. The same words from a job or an alert are quoted. */
const inTheirWords = (reason: string): string => (isUnreadable(reason) ? `"${reason}"` : reason);

const AS_REPORTED = ", as last reported. ";
/** How long an outage is taken to go on after the page that reported it can no longer be read. */
const REPORT_TTL_MS = DAY_MS;

/** Whether the row still follows what the check looked at. An edit in between makes its answer one to another question. */
const sameFollowed = (a: MonitorRow, b: MonitorRow): boolean =>
    a.url === b.url &&
    a.degradedIsDown === b.degradedIsDown &&
    a.components.map((c) => c.id).join("\n") === b.components.map((c) => c.id).join("\n");

/**
 * A status page is asked once a minute, and an answer from before the last check is already written down: counted
 * again, one failed request would use up the retries.
 */
const alreadyCounted = (m: MonitorRow, { askedAt }: Outcome): boolean =>
    askedAt !== undefined && m.lastCheckedAt !== null && askedAt <= m.lastCheckedAt;

export function createChecks(deps: {
    db: any;
    /** Brick's own database: `emitEvent` joins a transaction on it. */
    brickDb: Effect.Effect<any, never, Brick.DatabaseService<any>>;
    events: Brick.EventRefs<typeof uptimeEvents>;
}) {
    const { db, brickDb, events } = deps;
    const q = <A>(run: () => PromiseLike<A>) => Effect.tryPromise(run);

    const windows = (orgId: string) =>
        q(
            () =>
                db.select().from(maintenance).where(eq(maintenance.orgId, orgId)) as Promise<
                    Window[]
                >,
        );

    const checkMonitor = (m: MonitorRow, now = Date.now()) =>
        Effect.gen(function* () {
            const outcome = yield* judge(m, now);
            if (alreadyCounted(m, outcome)) return outcome;
            // The answer can be newer than the sweep this check belongs to, when someone looked in between.
            const at = Math.max(now, outcome.askedAt ?? now);
            return yield* record(m, yield* asLastReported(m, outcome, at), at);
        });

    const logged = (x: any, m: MonitorRow, outcome: Outcome, quiet: boolean, now: number) => {
        const day = utcDay(now);
        const up = outcome.ok ? 1 : 0;
        const latency = outcome.ok ? outcome.latencyMs : 0;
        const check = x.insert(checks).values({
            monitorId: m.id,
            ok: outcome.ok,
            status: outcome.status,
            latencyMs: outcome.latencyMs,
            ...outcome.timing,
            certDaysLeft: outcome.certDaysLeft,
            error: outcome.error,
            maintenance: quiet,
            checkedAt: now,
        });
        // No answer from a provider's status page says nothing about its uptime.
        if (quiet || isUnreadable(outcome.error)) return [check];
        const totals = x
            .insert(dailyStats)
            .values({
                id: `${m.id}:${day}`,
                monitorId: m.id,
                day,
                total: 1,
                up,
                latencySum: latency,
            })
            .onConflictDoUpdate({
                target: dailyStats.id,
                set: {
                    total: sql`${dailyStats.total} + 1`,
                    up: sql`${dailyStats.up} + ${up}`,
                    // The column is 32 bits wide: past that an average is a little low, and no check is lost.
                    latencySum: sql`least(${dailyStats.latencySum}::bigint + ${latency}, 2147483647)`,
                },
            });
        return [check, totals];
    };

    const record = (m: MonitorRow, seen: Outcome, now = Date.now()) =>
        Effect.gen(function* () {
            // The error can quote a push message or an answer. One that is not stored is a failure that is lost.
            const error = seen.error && storable(seen.error);
            const ofPage = seen.askedAt !== undefined;
            const outcome = { ...seen, error: error && !ofPage ? inTheirWords(error) : error };
            const quiet = inMaintenance(yield* windows(m.orgId), m.id, now);

            // An answer that monitors share is written under the lock, where it is known to be new.
            if (outcome.askedAt === undefined)
                for (const statement of logged(db, m, outcome, quiet, now))
                    yield* q(() => statement);

            yield* Brick.runInTransaction(yield* brickDb, (tx) =>
                decide(tx, m, outcome, quiet, now),
            );
            return outcome;
        });

    const openReason = (x: any, m: MonitorRow) =>
        Effect.map(
            q(
                () =>
                    x
                        .select({ reason: incidents.reason })
                        .from(incidents)
                        .where(eq(incidents.id, `${m.id}-${m.failingSince}`)) as Promise<
                        { reason: string }[]
                    >,
            ),
            ([open]) => open?.reason ?? null,
        );

    /**
     * A page that goes silent during an outage it reported does not take the outage back, for a day. `lastCheckedAt`
     * is null after a change of what is followed: the last report was about something else then.
     */
    const asLastReported = (m: MonitorRow, outcome: Outcome, now: number) =>
        Effect.gen(function* () {
            if (!outcome.silent || m.lastCheckedAt === null) return outcome;
            const [heard] = yield* q(
                () =>
                    db
                        .select({ ok: checks.ok, error: checks.error, at: checks.checkedAt })
                        .from(checks)
                        .where(
                            and(
                                eq(checks.monitorId, m.id),
                                or(isNull(checks.error), notLike(checks.error, `%${AS_REPORTED}%`)),
                            ),
                        )
                        .orderBy(desc(checks.checkedAt))
                        .limit(1) as Promise<{ ok: boolean; error: string | null; at: number }[]>,
            );
            // A report from before a check that crashed is not used: the choice of components may be another since.
            return !heard?.error ||
                isBroken(heard) ||
                isUnreadable(heard.error) ||
                now - heard.at >= REPORT_TTL_MS
                ? outcome
                : { ...outcome, error: `${heard.error}${AS_REPORTED}${outcome.error}` };
        });

    /**
     * A check takes seconds, and "Check now" or a push can overlap the sweep. So the state is read again here,
     * under a lock, and a check that began before the last one recorded changes nothing.
     */
    const decide = (tx: any, seen: MonitorRow, outcome: Outcome, quiet: boolean, now: number) =>
        Effect.gen(function* () {
            const [m] = yield* tx
                .select()
                .from(monitors)
                .where(eq(monitors.id, seen.id))
                .for("update") as Effect.Effect<MonitorRow[], Error>;
            if (!m || (m.lastCheckedAt !== null && now < m.lastCheckedAt)) return;
            if (alreadyCounted(m, outcome)) return;
            if (outcome.askedAt !== undefined && !sameFollowed(m, seen)) return;
            if (outcome.askedAt !== undefined)
                for (const statement of logged(tx, m, outcome, quiet, now))
                    yield* statement as Effect.Effect<unknown, Error>;

            const next = nextState(m, outcome.ok, quiet);
            let alerted: number | null = m.lastAlertAt;
            let failingSince = quiet
                ? m.failingSince
                : outcome.ok
                  ? null
                  : m.failures === 0
                    ? now
                    : (m.failingSince ?? now);

            // From "no answer" to a reported outage, or back after a day of silence: that is news, though the state
            // stays "down". What is known from now on gets an incident of its own.
            const opened =
                next.state === "down" &&
                next.transition === null &&
                !quiet &&
                outcome.askedAt !== undefined
                    ? yield* openReason(db, m)
                    : null;
            const switched =
                opened !== null && isUnreadable(opened) !== isUnreadable(outcome.error);
            if (switched) {
                yield* tx
                    .update(incidents)
                    .set({ resolvedAt: now, durationMs: now - m.failingSince! })
                    .where(eq(incidents.id, `${m.id}-${m.failingSince}`)) as Effect.Effect<
                    unknown,
                    Error
                >;
                failingSince = now;
            }

            if (next.transition === "down" || switched) {
                const since = failingSince ?? now;
                alerted = now;
                // Written with the state, not when the event arrives: the public page reads here whether "down" is
                // an outage that was reported.
                if (outcome.askedAt !== undefined)
                    yield* tx
                        .insert(incidents)
                        .values({
                            id: `${m.id}-${since}`,
                            orgId: m.orgId,
                            monitorId: m.id,
                            startedAt: since,
                            reason: outcome.error ?? "check failed",
                        })
                        .onConflictDoNothing() as Effect.Effect<unknown, Error>;
                yield* Brick.emitEvent(events.monitorDown, {
                    orgId: m.orgId,
                    monitorId: m.id,
                    name: m.name,
                    incidentId: `${m.id}-${since}`,
                    since,
                    at: now,
                    reason: outcome.error ?? "check failed",
                    replaces: switched,
                });
            } else if (
                next.state === "down" &&
                !quiet &&
                reminderDue(m, failingSince ?? now, now)
            ) {
                const since = failingSince ?? now;
                yield* Brick.emitEvent(events.monitorReminder, {
                    orgId: m.orgId,
                    monitorId: m.id,
                    name: m.name,
                    incidentId: `${m.id}-${since}`,
                    since,
                    at: now,
                    reason: outcome.error ?? "still down",
                });
                alerted = now;
            } else if (next.transition === "up") {
                const since = m.failingSince ?? now;
                alerted = null;
                yield* Brick.emitEvent(events.monitorUp, {
                    orgId: m.orgId,
                    monitorId: m.id,
                    name: m.name,
                    incidentId: `${m.id}-${since}`,
                    since,
                    at: now,
                    durationMs: now - since,
                });
            }

            yield* tx
                .update(monitors)
                .set({
                    state: next.state,
                    failures: next.failures,
                    failingSince,
                    lastAlertAt: alerted,
                    lastCheckedAt: now,
                })
                .where(eq(monitors.id, m.id)) as Effect.Effect<unknown, Error>;
        });

    const rounds = createRounds({ db, brickDb, events, judge, record });
    /**
     * A call from Alertmanager, or (with none) the regular look at what it last said. A look is always written
     * down, so uptime is measured over time; a call only when it changes the monitor, however often it repeats.
     */
    const heed = (given: MonitorRow, call: readonly Alert[] | null, now?: number) =>
        Effect.gen(function* () {
            let m = given;
            for (;;) {
                const verdict = yield* q(() => matchCall(m, call ?? []));
                const stale = yield* q(() => rematch(db, m));
                const ws = yield* windows(m.orgId);
                const done = yield* Brick.runInTransaction(yield* brickDb, (tx: any) =>
                    heedLocked(tx, m, call, { verdict, stale }, ws, now),
                );
                if (!("changed" in done)) return done.outcome;
                m = done.changed;
            }
        });

    /** `changed` is the row when its matchers were edited after the verdicts were worked out: nothing is written. */
    const heedLocked = (
        tx: any,
        m: MonitorRow,
        call: readonly Alert[] | null,
        { verdict, stale }: { verdict: Verdict; stale: Rematched },
        ws: Window[],
        now?: number,
    ) =>
        Effect.gen(function* () {
            const [held] = (yield* tx
                .select()
                .from(monitors)
                .where(eq(monitors.id, m.id))
                .for("update")) as MonitorRow[];
            if (!held || held.paused) return { outcome: null };
            if (held.matchers !== m.matchers) return { changed: held };
            // Read under the lock, so that the later of two calls also has the later time.
            const at = now ?? Date.now();
            yield* storeVerdicts(tx, held, stale);
            if (call) {
                yield* applyCall(tx, held, call, verdict, at);
                yield* tx
                    .update(monitors)
                    .set({ alertLastCallAt: at })
                    .where(eq(monitors.id, m.id));
            }
            const ready = yield* openHeld(tx, held, at);
            const dropped = yield* dropSilent(tx, held, at);
            const firing = yield* firingAlerts(tx, held);
            const outcome: Outcome =
                firing.length === 0
                    ? { ...failed(""), ok: true, error: null }
                    : failed(inTheirWords(reasonOf(firing)));
            const quiet = inMaintenance(ws, m.id, at);
            const [last] = (yield* tx
                .select({ id: checks.id, ok: checks.ok, quiet: checks.maintenance })
                .from(checks)
                .where(eq(checks.monitorId, m.id))
                .orderBy(desc(checks.checkedAt))
                .limit(1)) as { id: string; ok: boolean; quiet: boolean }[];
            if (!call || !last || last.ok !== outcome.ok || last.quiet !== quiet) {
                for (const statement of logged(tx, held, outcome, quiet, at))
                    yield* statement as Effect.Effect<unknown, Error>;
                yield* decide(tx, held, outcome, quiet, at);
            } else if (!outcome.ok)
                // Still down, maybe for other alerts: the newest check says which, and uptime gets
                // no extra sample. The groups of one outage arrive a call at a time.
                yield* tx
                    .update(checks)
                    .set({ error: outcome.error })
                    .where(eq(checks.id, last.id));
            // Due again when the wait is over, not at the next minute. It is in the row, so a restart keeps it.
            if (ready !== null)
                yield* tx
                    .update(monitors)
                    .set({ lastCheckedAt: ready - held.intervalSec * 1000 })
                    .where(eq(monitors.id, m.id));
            if (dropped.length > 0 && held.state === "down" && held.failingSince !== null) {
                const note = droppedNote(dropped, held.alertExpiryHours);
                yield* tx
                    .insert(incidents)
                    .values({
                        id: `${held.id}-${held.failingSince}`,
                        orgId: held.orgId,
                        monitorId: held.id,
                        startedAt: held.failingSince,
                        note,
                    })
                    .onConflictDoUpdate({
                        target: incidents.id,
                        set: {
                            // Newest first: what the limit cuts off is the oldest.
                            note: sql`left(concat_ws('. ', ${note}::text, nullif(${incidents.note}, '')), ${MAX_NOTE}::int)`,
                        },
                    });
            }
            return { outcome };
        }) as Effect.Effect<{ outcome: Outcome | null } | { changed: MonitorRow }, Error>;

    const checkDue = (now = Date.now()) =>
        Effect.gen(function* () {
            const all = (yield* q(() =>
                db.select().from(monitors).where(eq(monitors.paused, false)),
            )) as MonitorRow[];
            const due = all.filter((m) => (isLocated(m) ? roundDue(m, now) : isCheckDue(m, now)));
            yield* Effect.forEach(
                due,
                (m) =>
                    (MONITOR_KINDS[m.type].source === "alerts"
                        ? Effect.asVoid(heed(m, null, now))
                        : isLocated(m)
                          ? Effect.asVoid(rounds.start(m, now))
                          : Effect.asVoid(checkMonitor(m, now))
                    ).pipe(
                        Effect.catchCause((cause) =>
                            Effect.sync(() =>
                                console.error(`[uptime] check of ${m.name} broke:`, cause),
                            ),
                        ),
                    ),
                // Brick leases the schedule, so a long sweep delays the next one instead of overlapping it.
                { concurrency: 32 },
            );
            return due.length;
        });

    const prune = (now = Date.now()) =>
        Effect.gen(function* () {
            yield* q(() => db.delete(checks).where(lt(checks.checkedAt, now - 7 * DAY_MS)));
            yield* q(() =>
                db.delete(dailyStats).where(lt(dailyStats.day, utcDay(now - 120 * DAY_MS))),
            );
            yield* q(() =>
                db.delete(notificationLog).where(lt(notificationLog.sentAt, now - 30 * DAY_MS)),
            );
            yield* q(() =>
                db.delete(monitorAlerts).where(lt(monitorAlerts.resolvedAt, now - DAY_MS)),
            );
            yield* q(() =>
                db
                    .delete(statusSubscribers)
                    .where(
                        and(
                            isNull(statusSubscribers.confirmedAt),
                            lt(statusSubscribers.mailedAt, now - CONFIRM_TTL_MS),
                        ),
                    ),
            );
        });

    return { checkMonitor, record, heed, checkDue, prune, windows, rounds };
}
