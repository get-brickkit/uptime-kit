import { and, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import { targetOf } from "../../../logic";
import { downNotice, Notifier, NotifyFailed, upNotice, type Notice } from "../../../notify";
import { channels } from "../resources/channel/channels.table";
import { incidents } from "../resources/incident/incidents.table";
import { monitors } from "../resources/monitor/monitors.table";
import { notificationLog } from "../tables/notification-log.table";
import { q } from "../shared";
import { isUnreadable } from "../../../../web/shared/status-page";
import { Db } from "../context";
import { uptime } from "../uptime.service";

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

const { events } = uptime;

/**
 * Tells the channels of a monitor about a down, a reminder while still down, or an up. Delivery is at least once:
 * a notification is logged under `<delivery id>:<channel id>` once it is sent, and a retry skips what is logged.
 */
export const notify = uptime.listener({
    name: "notify",
    on: [events.monitorDown, events.monitorReminder, events.monitorUp],
    run: function* (delivery) {
        const db = yield* Db;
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
        // An up that only means the alerts went quiet must not read like a recovery.
        const [incident] = (yield* q(() =>
            db
                .select({ note: incidents.note, reason: incidents.reason })
                .from(incidents)
                .where(and(eq(incidents.id, p.incidentId), eq(incidents.orgId, p.orgId))),
        )) as { note: string; reason: string }[];
        const notice: Notice =
            delivery.name === events.monitorUp.name
                ? upNotice(who, p.durationMs, p.at, incident)
                : downNotice(
                      who,
                      delivery.name === events.monitorReminder.name && !isUnreadable(p.reason)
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
                        db.select().from(notificationLog).where(eq(notificationLog.id, key)),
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
            return yield* Effect.fail(new NotifyFailed({ reason: failures.join("; ") }));
    },
});
