import { emitEvent, type EventRefs } from "@brickkit/core";
import { eq, lt, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { uptimeEvents } from "./events";
import {
    DAY_MS,
    PUSH_GRACE_SEC,
    inMaintenance,
    isDue,
    jsonQueryError,
    nextState,
    pushOverdue,
    reminderDue,
    statusAccepted,
    utcDay,
    type Window,
} from "./logic";
import { Probe, ProbeFailed } from "./probe";
import { checks, dailyStats, maintenance, monitors, notificationLog } from "./schema";

export type MonitorRow = typeof monitors.$inferSelect;

/** What one check found, in the terms the app records. */
export interface Outcome {
    ok: boolean;
    status: number | null;
    latencyMs: number;
    certDaysLeft: number | null;
    error: string | null;
}

const failed = (error: string): Outcome => ({
    ok: false,
    status: null,
    latencyMs: 0,
    certDaysLeft: null,
    error,
});

/** The host and port of an https address, for the certificate probe. */
const tlsTarget = (url: string) => {
    const parsed = new URL(url);
    return { host: parsed.hostname, port: Number(parsed.port) || 443 };
};

type Target = Pick<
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
>;

/** The keyword rule on a text: the error, or null when it holds (or none is set). */
const keywordError = (m: Pick<Target, "keyword" | "keywordMode">, text: string) => {
    if (m.keyword === "") return null;
    const found = text.includes(m.keyword);
    if (m.keywordMode === "include" && !found) return `keyword "${m.keyword}" not found`;
    if (m.keywordMode === "exclude" && found) return `keyword "${m.keyword}" found`;
    return null;
};

/** What a monitor that answered at all still has to satisfy. */
const answered = (
    m: Target,
    seen: { status?: number; latencyMs: number },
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
    };
};

/** Upside down: a result that would be up is down, and the other way round. */
const upsideDown = (o: Outcome): Outcome =>
    o.ok
        ? { ...o, ok: false, error: "up, but the monitor expects it to be down" }
        : { ...o, ok: true, error: null };

const probeIt = (m: Target): Effect.Effect<Outcome, ProbeFailed, Probe> =>
    Effect.gen(function* () {
        const probe = yield* Probe;
        switch (m.type) {
            case "tcp":
                return answered(
                    m,
                    yield* probe.tcp({ host: m.host, port: m.port, timeoutMs: m.timeoutMs }),
                    null,
                );
            case "ping":
                return answered(
                    m,
                    yield* probe.ping({ host: m.host, timeoutMs: m.timeoutMs }),
                    null,
                );
            case "websocket":
                return answered(
                    m,
                    yield* probe.websocket({
                        url: m.url,
                        timeoutMs: m.timeoutMs,
                        ignoreTls: m.ignoreTls,
                    }),
                    null,
                );
            case "dns": {
                const seen = yield* probe.dns({
                    host: m.host,
                    type: m.dnsType,
                    server: m.dnsServer,
                    timeoutMs: m.timeoutMs,
                });
                return answered(m, seen, keywordError(m, seen.records.join("\n")));
            }
            case "cert": {
                const seen = yield* probe.cert({ ...tlsTarget(m.url), timeoutMs: m.timeoutMs });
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
            }
            case "push":
                // Only judged when no heartbeat arrived in time: a push that did arrive is recorded where it comes in.
                return failed(`no heartbeat in ${m.intervalSec + PUSH_GRACE_SEC} seconds`);
            default: {
                const seen = yield* probe.http({
                    url: m.url,
                    timeoutMs: m.timeoutMs,
                    wantBody: m.keyword !== "" || m.jsonPath !== "",
                    method: m.method,
                    headers: Object.fromEntries(m.headers.map((h) => [h.name, h.value])),
                    body: m.body,
                    ignoreTls: m.ignoreTls,
                    followRedirects: m.followRedirects,
                });
                const fault = !statusAccepted(m.acceptedStatus, seen.status)
                    ? `status ${seen.status} is outside ${m.acceptedStatus}`
                    : (keywordError(m, seen.body) ??
                      (m.jsonPath === ""
                          ? null
                          : yield* Effect.promise(() =>
                                jsonQueryError(seen.body, m.jsonPath, m.jsonOp, m.jsonExpected),
                            )));
                return answered(m, seen, fault);
            }
        }
    });

/**
 * Probe a monitor and judge what came back. A failed probe is a result, not an
 * error: this Effect cannot fail, so one broken monitor never stops a sweep.
 */
export const judge = (m: Target): Effect.Effect<Outcome, never, Probe> =>
    probeIt(m).pipe(
        Effect.catchTag("ProbeFailed", (e: ProbeFailed) => Effect.succeed(failed(e.reason))),
        Effect.map((o) => (m.invert && m.type !== "push" ? upsideDown(o) : o)),
    );

/** Everything that reads or writes the database for a check. `db` is the service's own database, which events are recorded through. */
export function createChecks(deps: { db: any; events: EventRefs<typeof uptimeEvents> }) {
    const { db, events } = deps;
    const q = <A>(run: () => PromiseLike<A>) => Effect.tryPromise(run);

    /** The maintenance windows of one account: another account's window never silences this one's monitors. */
    const windows = (orgId: string) =>
        q(
            () =>
                db.select().from(maintenance).where(eq(maintenance.orgId, orgId)) as Promise<
                    Window[]
                >,
        );

    /**
     * Probe one monitor, record the check, and move its state. A monitor that
     * goes down or comes back records an event first and updates its row after,
     * so a crash in between repeats the event rather than losing it.
     */
    const checkMonitor = (m: MonitorRow, now = Date.now()) =>
        Effect.gen(function* () {
            return yield* record(m, yield* judge(m), now);
        });

    /** Record what a check found: the check row, the day's totals, and the monitor's state, with the events a change raises. */
    const record = (m: MonitorRow, outcome: Outcome, now = Date.now()) =>
        Effect.gen(function* () {
            const quiet = inMaintenance(yield* windows(m.orgId), m.id, now);

            yield* q(() =>
                db.insert(checks).values({
                    monitorId: m.id,
                    ok: outcome.ok,
                    status: outcome.status,
                    latencyMs: outcome.latencyMs,
                    certDaysLeft: outcome.certDaysLeft,
                    error: outcome.error,
                    maintenance: quiet,
                    checkedAt: now,
                }),
            );
            // Time under maintenance is left out of uptime.
            if (!quiet) {
                const day = utcDay(now);
                const up = outcome.ok ? 1 : 0;
                const latency = outcome.ok ? outcome.latencyMs : 0;
                yield* q(() =>
                    db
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
                                latencySum: sql`${dailyStats.latencySum} + ${latency}`,
                            },
                        }),
                );
            }

            const next = nextState(m, outcome.ok, quiet);
            let alerted: number | null = m.lastAlertAt;
            const failingSince = quiet
                ? m.failingSince
                : outcome.ok
                  ? null
                  : m.failures === 0
                    ? now
                    : (m.failingSince ?? now);

            if (next.transition === "down") {
                const since = failingSince ?? now;
                alerted = now;
                yield* emitEvent(events.monitorDown, {
                    orgId: m.orgId,
                    monitorId: m.id,
                    name: m.name,
                    incidentId: `${m.id}-${since}`,
                    since,
                    at: now,
                    reason: outcome.error ?? "check failed",
                });
            } else if (
                next.state === "down" &&
                !quiet &&
                reminderDue(m, failingSince ?? now, now)
            ) {
                const since = failingSince ?? now;
                yield* emitEvent(events.monitorReminder, {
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
                yield* emitEvent(events.monitorUp, {
                    orgId: m.orgId,
                    monitorId: m.id,
                    name: m.name,
                    incidentId: `${m.id}-${since}`,
                    since,
                    at: now,
                    durationMs: now - since,
                });
            }

            yield* q(() =>
                db
                    .update(monitors)
                    .set({
                        state: next.state,
                        failures: next.failures,
                        failingSince,
                        lastAlertAt: alerted,
                        lastCheckedAt: now,
                    })
                    .where(eq(monitors.id, m.id)),
            );
            return outcome;
        });

    /** Check every monitor that is due, a few at a time. One that breaks is logged and does not stop the rest. */
    const checkDue = (now = Date.now()) =>
        Effect.gen(function* () {
            const all = (yield* q(() =>
                db.select().from(monitors).where(eq(monitors.paused, false)),
            )) as MonitorRow[];
            const due = all.filter((m) =>
                m.type === "push" ? pushOverdue(m, now) : isDue(m, now),
            );
            yield* Effect.forEach(
                due,
                (m) =>
                    checkMonitor(m, now).pipe(
                        Effect.catchCause((cause) =>
                            Effect.sync(() =>
                                console.error(`[uptime] check of ${m.name} broke:`, cause),
                            ),
                        ),
                    ),
                // Checks mostly wait on the network; 32 at once keeps a few 60-second timeouts from holding up the rest.
                // Brick leases the schedule, so a long sweep delays the next one instead of overlapping it.
                { concurrency: 32 },
            );
            return due.length;
        });

    /** Drop what is old: raw checks after a week, daily totals after four months. */
    const prune = (now = Date.now()) =>
        Effect.gen(function* () {
            yield* q(() => db.delete(checks).where(lt(checks.checkedAt, now - 7 * DAY_MS)));
            yield* q(() =>
                db.delete(dailyStats).where(lt(dailyStats.day, utcDay(now - 120 * DAY_MS))),
            );
            yield* q(() =>
                db.delete(notificationLog).where(lt(notificationLog.sentAt, now - 30 * DAY_MS)),
            );
        });

    return { checkMonitor, record, checkDue, prune, windows };
}
