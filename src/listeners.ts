import { defineListener, type EventRefs } from "@brickkit/core";
import { and, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import type { uptimeEvents } from "./events";
import { targetOf } from "./logic";
import { downNotice, Notifier, NotifyFailed, upNotice, type Notice } from "./notify";
import { channels, incidents, monitors, notificationLog } from "./schema";

type Down = {
    orgId: string;
    monitorId: string;
    name: string;
    incidentId: string;
    since: number;
    at: number;
    reason: string;
};
type Up = {
    orgId: string;
    monitorId: string;
    name: string;
    incidentId: string;
    since: number;
    at: number;
    durationMs: number;
};

/**
 * Three listeners on the events a check records (down, a reminder while still down, up). Delivery is at least
 * once, so each is safe to run twice for the same event:
 *
 * - the incident rows are upserts on an id the check derived, whichever event arrives first;
 * - a notification is logged under `<delivery id>:<channel id>` once it is sent, and a retry skips what is logged.
 */
export function createListeners(deps: {
    db: any;
    events: EventRefs<typeof uptimeEvents>;
    /** Provides the services the Effects need: the app's layers. */
    run: <A, E>(effect: Effect.Effect<A, E, Notifier>) => Effect.Effect<A, E>;
}) {
    const { db, events, run } = deps;
    const q = <A>(go: () => PromiseLike<A>) => Effect.tryPromise(go);

    const openIncident = defineListener({
        name: "open-incident",
        on: events.monitorDown,
        run: ({ payload: p }) =>
            q(() =>
                db
                    .insert(incidents)
                    .values({
                        id: p.incidentId,
                        orgId: p.orgId,
                        monitorId: p.monitorId,
                        startedAt: p.since,
                        reason: p.reason,
                    })
                    .onConflictDoUpdate({
                        target: incidents.id,
                        set: { startedAt: p.since, reason: p.reason },
                    }),
            ).pipe(Effect.asVoid),
    });

    const closeIncident = defineListener({
        name: "close-incident",
        on: events.monitorUp,
        run: ({ payload: p }) =>
            q(() =>
                db
                    .insert(incidents)
                    .values({
                        id: p.incidentId,
                        orgId: p.orgId,
                        monitorId: p.monitorId,
                        startedAt: p.since,
                        resolvedAt: p.at,
                        durationMs: p.durationMs,
                    })
                    .onConflictDoUpdate({
                        target: incidents.id,
                        set: { resolvedAt: p.at, durationMs: p.durationMs },
                    }),
            ).pipe(Effect.asVoid),
    });

    const notify = defineListener({
        name: "notify",
        on: [events.monitorDown, events.monitorReminder, events.monitorUp],
        run: (delivery) =>
            run(
                Effect.gen(function* () {
                    const p = delivery.payload as Down & Up;
                    const [monitor] = (yield* q(() =>
                        db
                            .select()
                            .from(monitors)
                            .where(and(eq(monitors.id, p.monitorId), eq(monitors.orgId, p.orgId))),
                    )) as (typeof monitors.$inferSelect)[];
                    if (!monitor || monitor.channelIds.length === 0) return;
                    const rows = (yield* q(() =>
                        db
                            .select()
                            .from(channels)
                            // Only the monitor's organization's channels: an id that names someone else's is ignored.
                            .where(
                                and(
                                    inArray(channels.id, monitor.channelIds),
                                    eq(channels.orgId, monitor.orgId),
                                ),
                            ),
                    )) as (typeof channels.$inferSelect)[];
                    const who = { id: monitor.id, name: p.name, url: targetOf(monitor) };
                    const notice: Notice =
                        delivery.name === events.monitorUp.name
                            ? upNotice(who, p.durationMs, p.at)
                            : downNotice(
                                  who,
                                  delivery.name === events.monitorReminder.name
                                      ? `${p.reason} (still down)`
                                      : p.reason,
                                  p.at,
                              );
                    const notifier = yield* Notifier;
                    const recovered = delivery.name === events.monitorUp.name;

                    const problems = yield* Effect.forEach(
                        // A channel that opted out of recovery notices hears nothing when the monitor is back up.
                        rows.filter((channel) => !recovered || channel.sendOnRecovery),
                        (channel) =>
                            Effect.gen(function* () {
                                const key = `${delivery.deliveryId}:${channel.id}`;
                                const sent = yield* q(() =>
                                    db
                                        .select()
                                        .from(notificationLog)
                                        .where(eq(notificationLog.id, key)),
                                );
                                if ((sent as unknown[]).length > 0) return null;
                                const problem = yield* notifier.send(channel, notice).pipe(
                                    Effect.as(null),
                                    Effect.catchTag("NotifyFailed", (e) =>
                                        Effect.succeed(`${channel.name}: ${e.reason}`),
                                    ),
                                );
                                if (problem === null)
                                    yield* q(() =>
                                        db
                                            .insert(notificationLog)
                                            .values({
                                                id: key,
                                                channelId: channel.id,
                                                monitorId: monitor.id,
                                                event: delivery.name,
                                            })
                                            .onConflictDoNothing(),
                                    );
                                return problem;
                            }),
                        { concurrency: 4 },
                    );
                    const failures = problems.filter((x) => x !== null);
                    // Failing the delivery retries it later; the log keeps the channels that already got it from hearing twice.
                    if (failures.length > 0)
                        return yield* Effect.fail(
                            new NotifyFailed({ reason: failures.join("; ") }),
                        );
                }),
            ),
    });

    return [openIncident, closeIncident, notify];
}
