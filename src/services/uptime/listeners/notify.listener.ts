import { and, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import { targetOf } from "../../../logic";
import { downNotice, Notifier, NotifyFailed, upNotice, type Notice } from "../../../notify";
import { channels } from "../resources/channel/channels.table";
import { monitors } from "../resources/monitor/monitors.table";
import { notificationLog } from "../tables/notification-log.table";
import { q } from "../shared";
import type { Kit } from "../kit";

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

export const addNotify = ({ service, db, run }: Kit) => {
    const { events } = service;

    return service.listener({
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
};
