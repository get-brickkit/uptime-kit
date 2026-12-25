import { and, eq, like } from "drizzle-orm";
import { Effect } from "effect";
import { Mailer, Notifier, NotifyFailed, offlineNotice, onlineNotice } from "../../../notify";
import { Db } from "../context";
import { q } from "../shared";
import { channels } from "../resources/channel/channels.table";
import { locations } from "../tables/locations.table";
import { member } from "../tables/member.table";
import { notificationLog } from "../tables/notification-log.table";
import { user } from "../tables/user.table";
import { uptime } from "../uptime.service";

const { events } = uptime;

/**
 * One notice when a location stops calling: to its channel, else by mail to the team's owners. PagerDuty and
 * Opsgenie hold an alert open, so they alone also hear that it is back. Delivery is at least once: what was
 * sent is logged and skipped on a retry.
 */
export const notifyLocation = uptime.listener({
    name: "notify-location",
    on: [events.locationOffline, events.locationOnline],
    run: function* (delivery) {
        const db = yield* Db;
        const p = delivery.payload as {
            orgId: string;
            locationId: string;
            name: string;
            since: number;
            at: number;
            upgrade?: boolean;
        };
        const back = delivery.name === events.locationOnline.name;
        const [location] = (yield* q(() =>
            db
                .select()
                .from(locations)
                .where(and(eq(locations.id, p.locationId), eq(locations.orgId, p.orgId))),
        )) as (typeof locations.$inferSelect)[];
        if (!location) return;
        const [channel] = (yield* q(() =>
            location.channelId
                ? db
                      .select()
                      .from(channels)
                      .where(and(eq(channels.id, location.channelId), eq(channels.orgId, p.orgId)))
                : Promise.resolve([]),
        )) as (typeof channels.$inferSelect)[];
        if (back && channel?.kind !== "pagerduty" && channel?.kind !== "opsgenie") return;
        const who = { id: location.id, name: p.name };
        const notice = back
            ? onlineNotice(who, p.at)
            : offlineNotice(who, p.since, p.upgrade === true, p.at);

        /** Sends once per delivery and receiver. */
        const once = <R>(receiver: string, send: Effect.Effect<void, NotifyFailed, R>) =>
            Effect.gen(function* () {
                const key = `${delivery.deliveryId}:${receiver}`;
                const sent = (yield* q(() =>
                    db.select().from(notificationLog).where(eq(notificationLog.id, key)),
                )) as unknown[];
                if (sent.length > 0) return;
                // An address the mail server refuses for good counts as told, so that no retry asks again.
                yield* send.pipe(
                    Effect.catchIf(
                        (e) => e.permanent === true,
                        (e) => Effect.logWarning(`Offline notice not sent: ${e.reason}`),
                    ),
                );
                yield* q(() =>
                    db
                        .insert(notificationLog)
                        .values({
                            id: key,
                            channelId: channel?.id ?? "",
                            monitorId: `location:${location.id}`,
                            event: delivery.name,
                        })
                        .onConflictDoNothing(),
                );
            });

        if (channel) {
            const notifier = yield* Notifier;
            return yield* once(channel.id, notifier.send(channel, notice));
        }
        const owners = (yield* q(() =>
            db
                .select({ id: user.id, email: user.email })
                .from(member)
                .innerJoin(user, eq(user.id, member.userId))
                .where(and(eq(member.organizationId, p.orgId), like(member.role, "%owner%"))),
        )) as { id: string; email: string }[];
        const mailer = yield* Mailer;
        const failed = yield* Effect.forEach(owners, (owner) =>
            once(
                owner.id,
                mailer.send({ to: owner.email, subject: notice.title, text: notice.text }),
            ).pipe(
                Effect.as(null),
                Effect.catchTag("NotifyFailed", (e: NotifyFailed) => Effect.succeed(e.reason)),
            ),
        );
        const reasons = failed.filter((x) => x !== null);
        if (reasons.length > 0)
            return yield* Effect.fail(new NotifyFailed({ reason: reasons.join("; ") }));
    },
});
