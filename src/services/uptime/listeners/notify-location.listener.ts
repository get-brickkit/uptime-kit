import { and, eq, like } from "drizzle-orm";
import { Clock, Effect } from "effect";
import {
    APPRISE_AT_ONCE,
    APPRISE_LIMIT_MS,
    Mailer,
    Notifier,
    NotifyFailed,
    offlineNotice,
    onlineNotice,
    within,
} from "../../../notify";
import { ALERT_ATTEMPTS, keepLastFailure, type Part } from "../../../last-failure";
import { Db } from "../context";
import { q } from "../shared";
import { channels } from "../resources/channel/channels.table";
import { locations } from "../tables/locations.table";
import { member } from "../tables/member.table";
import { notificationLog } from "../tables/notification-log.table";
import { user } from "../tables/user.table";
import { uptime } from "../uptime.service";
import { targets } from "./notify.listener";

const { events } = uptime;

/**
 * PagerDuty and Opsgenie hold an alert open, so they alone also hear that it is back. Delivery is at least once: what was
 * sent is logged and skipped on a retry.
 */
export const notifyLocation = uptime.listener({
    name: "notify-location",
    on: [events.locationOffline, events.locationOnline],
    maxAttempts: ALERT_ATTEMPTS,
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

        const once = (key: string, send: Effect.Effect<void, NotifyFailed>) =>
            Effect.gen(function* (): Effect.fn.Return<Part["result"], unknown> {
                const sent = (yield* q(() =>
                    db.select().from(notificationLog).where(eq(notificationLog.id, key)),
                )) as unknown[];
                if (sent.length > 0) return "skipped";
                // An address the mail server refuses for good counts as told, so that no retry asks again.
                const result = yield* send.pipe(
                    Effect.as("sent" as const),
                    Effect.catchTag("NotifyFailed", (e) => Effect.succeed(e)),
                );
                if (result !== "sent") {
                    if (!result.permanent) return result;
                    yield* Effect.logWarning(`Offline notice not sent: ${result.reason}`);
                }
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
                return result;
            });

        const told = Effect.gen(function* () {
            if (channel) {
                const notifier = yield* Notifier;
                const deadline = (yield* Clock.currentTimeMillis) + APPRISE_LIMIT_MS;
                const to = targets(delivery.deliveryId, channel, delivery.attempt);
                const parts = yield* keepLastFailure(
                    db,
                    channel,
                    delivery.attempt,
                    to.map((part) => part.key),
                    { monitor: null, location: who },
                    Effect.forEach(
                        to,
                        (part) => {
                            const send = notifier.send(part.channel, notice);
                            return Effect.map(
                                once(
                                    part.key,
                                    channel.kind === "apprise" ? within(deadline, send) : send,
                                ),
                                (result) => ({ url: part.url, result }),
                            );
                        },
                        { concurrency: APPRISE_AT_ONCE },
                    ),
                );
                return parts.map((part) => part.result);
            }
            const owners = (yield* q(() =>
                db
                    .select({ id: user.id, email: user.email })
                    .from(member)
                    .innerJoin(user, eq(user.id, member.userId))
                    .where(and(eq(member.organizationId, p.orgId), like(member.role, "%owner%"))),
            )) as { id: string; email: string }[];
            const mailer = yield* Mailer;
            return yield* Effect.forEach(owners, (owner) =>
                once(
                    `${delivery.deliveryId}:${owner.id}`,
                    mailer.send({ to: owner.email, subject: notice.title, text: notice.text }),
                ),
            );
        });
        const reasons = (yield* told).flatMap((result) =>
            typeof result === "string" || result.permanent ? [] : [result.reason],
        );
        if (reasons.length > 0)
            return yield* Effect.fail(new NotifyFailed({ reason: reasons.join("; ") }));
    },
});
