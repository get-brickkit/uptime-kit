import { and, eq } from "drizzle-orm";
import { Clock, Effect } from "effect";
import {
    APPRISE_AT_ONCE,
    APPRISE_LIMIT_MS,
    Mailer,
    Notifier,
    brokenNotice,
    NotifyFailed,
    offlineNotice,
    onlineNotice,
    readerOf,
    within,
} from "../../../notify";
import {
    ALERT_ATTEMPTS,
    keepLastFailure,
    setLastFailure,
    setOwnerMailFailure,
    setOwnerMailPartly,
    type Part,
} from "../../../last-failure";
import type { Went } from "../../../pace";
import { GIVE_UP_MS, olderNoticeWaits, putBack } from "../../../waiting-alerts";
import { Db, Pace, Smtp } from "../context";
import { ownersOf } from "../helpers";
import { q } from "../shared";
import { channels } from "../resources/channel/channels.table";
import { locations } from "../tables/locations.table";
import { notificationLog } from "../tables/notification-log.table";
import { uptime } from "../uptime.service";
import { targets } from "./notify.listener";

const { events } = uptime;
const REFUSED = ":refused";
const NO_MAIL_SERVER = "no mail server is set up";

/**
 * PagerDuty and Opsgenie hold an alert open, so they alone also hear that it is back. Delivery is at least once: what was
 * sent is logged and skipped on a retry.
 */
export const notifyLocation = uptime.listener({
    name: "notify-location",
    on: [events.locationOffline, events.locationOnline, events.checksBroken],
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
            monitors: string[];
            locations: string[];
        };
        const row = { id: delivery.deliveryId, attempts: delivery.attempt };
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
        const pager = channel?.kind === "pagerduty" || channel?.kind === "opsgenie";
        if (back && !pager) return;
        const who = { id: location.id, name: p.name };
        const notice = back
            ? onlineNotice(who, p.at)
            : delivery.name === events.checksBroken.name
              ? brokenNotice(who, p.monitors, p.locations, p.at, pager)
              : offlineNotice(who, p.since, p.upgrade === true, p.at);

        const once = (key: string, send: Effect.Effect<void, NotifyFailed>) =>
            Effect.gen(function* (): Effect.fn.Return<Part["result"], unknown> {
                const sent = (yield* q(() =>
                    db.select().from(notificationLog).where(eq(notificationLog.id, key)),
                )) as (typeof notificationLog.$inferSelect)[];
                if (sent.length > 0)
                    return sent[0]!.event.endsWith(REFUSED) ? "refused" : "skipped";
                // An address the mail server refuses for good counts as told, so that no retry asks again.
                const result = yield* send.pipe(
                    Effect.as("sent" as const),
                    Effect.catchTag("NotifyFailed", (e) => Effect.succeed(e)),
                );
                if (result !== "sent") {
                    if (result.limited) {
                        // The longest wait of its Apprise URLs.
                        const waits = [limit?.waitMs, result.limited.waitMs].flatMap(
                            (ms) => ms ?? [],
                        );
                        limit = { waitMs: waits.length > 0 ? Math.max(...waits) : undefined };
                        if ((yield* Clock.currentTimeMillis) - p.at < GIVE_UP_MS) {
                            later = true;
                            return "limited";
                        }
                    }
                    if (!result.permanent) return result;
                    yield* Effect.logWarning(`Notice about a location not sent: ${result.reason}`);
                    // Now, and not after the other owners: if this try is cut off, the next one leaves this owner out.
                    if (!channel)
                        yield* setOwnerMailFailure(db, location, {
                            at: yield* Clock.currentTimeMillis,
                            reason: result.reason,
                            monitor: null,
                            location: who,
                        });
                }
                yield* q(() =>
                    db
                        .insert(notificationLog)
                        .values({
                            id: key,
                            channelId: channel?.id ?? "",
                            monitorId: `location:${location.id}`,
                            event: result === "sent" ? delivery.name : delivery.name + REFUSED,
                        })
                        .onConflictDoNothing(),
                );
                return result;
            });

        let limit: NotifyFailed["limited"];
        let later = false;
        const told = Effect.gen(function* () {
            if (channel) {
                const notifier = yield* Notifier;
                const deadline = (yield* Clock.currentTimeMillis) + APPRISE_LIMIT_MS;
                const to = targets(delivery.deliveryId, channel, delivery.attempt);
                const parts = yield* keepLastFailure(
                    db,
                    (failure) => setLastFailure(db, channel, failure),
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
            const owners = yield* q(() => ownersOf(db, p.orgId));
            const mailer = yield* Mailer;
            const smtp = yield* Smtp;
            const configured = yield* q(() => smtp.configured());
            const got = (result: Part["result"]) => result === "sent" || result === "skipped";
            let partly = false;
            const keyOf = (owner: { id: string }) => `${delivery.deliveryId}:${owner.id}`;
            const parts = yield* keepLastFailure(
                db,
                (failure) =>
                    Effect.flatMap(Clock.currentTimeMillis, (at) =>
                        setOwnerMailFailure(
                            db,
                            location,
                            // Without a mail server the mail only goes to the log.
                            !configured
                                ? { at, reason: NO_MAIL_SERVER, monitor: null, location: who }
                                : failure && { ...failure, ...(partly ? { partly } : {}) },
                        ),
                    ),
                delivery.attempt,
                owners.map(keyOf),
                { monitor: null, location: who },
                Effect.forEach(owners, (owner) =>
                    Effect.map(
                        once(
                            keyOf(owner),
                            mailer.send({
                                to: owner.email,
                                subject: notice.title,
                                text: notice.text,
                            }),
                        ),
                        (result) => {
                            partly ||= got(result);
                            return { url: 0, result };
                        },
                    ),
                ),
            );
            if (partly && parts.some((part) => part.result === "refused"))
                yield* setOwnerMailPartly(db, location);
            return parts.map((part) => part.result);
        });
        const pace = yield* Pace;
        const now = yield* Clock.currentTimeMillis;
        // A pager opens and closes an alert, so it has to hear "offline" and "online" in their order.
        if (pager && (yield* olderNoticeWaits(db, row.id, location.id, p.at))) {
            yield* putBack(db, row, now + 1000);
            return yield* Effect.interrupt;
        }
        const turn = channel ? pace.begin(channel.id, readerOf(channel.kind), false, now) : null;
        if (turn !== null) {
            yield* putBack(db, row, turn);
            return yield* Effect.interrupt;
        }
        let went: Went = "failed";
        const results = yield* told.pipe(
            Effect.tap((all) =>
                Effect.sync(() => {
                    if (limit) went = { limited: limit.waitMs };
                    else if (all.every((result) => typeof result === "string")) went = "sent";
                }),
            ),
            Effect.ensuring(
                Effect.map(Clock.currentTimeMillis, (at) => {
                    if (channel) pace.done(channel.id, went, at);
                }),
            ),
        );
        if (later) {
            // The pace says until when. Another URL that failed uses up no try either: they share the row.
            yield* putBack(db, row, (yield* Clock.currentTimeMillis) + 1000);
            return yield* Effect.interrupt;
        }
        const reasons = results.flatMap((result) =>
            typeof result === "string" || result.permanent ? [] : [result.reason],
        );
        if (reasons.length > 0)
            return yield* Effect.fail(new NotifyFailed({ reason: reasons.join("; ") }));
    },
});
