import { createHash } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { Clock, Effect, Semaphore } from "effect";
import { appriseUrls } from "../../../channels";
import { ALERT_ATTEMPTS, keepLastFailure, setLastFailure, type Part } from "../../../last-failure";
import { targetOf } from "../../../logic";
import {
    APPRISE_AT_ONCE,
    APPRISE_LIMIT_MS,
    downNotice,
    Notifier,
    NotifyFailed,
    upNotice,
    within,
    type Notice,
} from "../../../notify";
import { channels } from "../resources/channel/channels.table";
import { incidents } from "../resources/incident/incidents.table";
import { monitors } from "../resources/monitor/monitors.table";
import { notificationLog } from "../tables/notification-log.table";
import { outbox } from "../tables/outbox.table";
import { q } from "../shared";
import { MONITOR_KINDS } from "../../../../web/shared/monitor-types";
import { isUnreadable } from "../../../../web/shared/status-page";
import { Db, Pace } from "../context";
import { uptime } from "../uptime.service";

type Down = {
    orgId: string;
    monitorId: string;
    name: string;
    incidentId: string;
    since: number;
    at: number;
    reason: string;
    replaces?: boolean;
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
 * What one channel sends to, each with the key it is logged under. Apprise URLs count one by one, so a retry skips
 * those that got it. Each try starts further down the list, so URLs that hang at the top cannot starve the rest.
 */
export const targets = (
    deliveryId: string,
    channel: typeof channels.$inferSelect,
    attempt: number,
) => {
    const key = `${deliveryId}:${channel.id}`;
    const urls = channel.kind === "apprise" ? appriseUrls(channel.config.urls ?? "") : [];
    if (urls.length === 0) return [{ key, channel, url: 0 }];
    const all = urls.map((url, i) => ({
        url: urls.length > 1 ? i + 1 : 0,
        key: `${key}:${createHash("sha256").update(url).digest("hex").slice(0, 16)}`,
        channel: {
            ...channel,
            name: urls.length > 1 ? `${channel.name} URL ${i + 1}` : channel.name,
            config: { ...channel.config, urls: url },
        },
    }));
    const from = ((attempt - 1) * APPRISE_AT_ONCE) % all.length;
    return [...all.slice(from), ...all.slice(0, from)];
};

/**
 * Brick counts a try when it hands an event out. Given back, an alert that has not begun keeps that try, and the next
 * server sends it at once.
 */
const giveBack = (db: any, deliveryId: string) =>
    q(() =>
        db
            .update(outbox)
            .set({ status: "pending", claimedAt: null, attempts: sql`${outbox.attempts} - 1` })
            .where(and(eq(outbox.id, deliveryId), eq(outbox.status, "claimed"))),
    );

/**
 * Delivery is at least once: each send is logged under `<delivery id>:<channel id>` (plus a hash of each Apprise URL),
 * and a retry skips what is logged.
 */
export const notify = uptime.listener({
    name: "notify",
    on: [events.monitorDown, events.monitorReminder, events.monitorUp],
    maxAttempts: ALERT_ATTEMPTS,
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
        // Late, after another incident took its place: it would speak of, and reopen, what is over.
        const current = `${monitor.id}-${monitor.failingSince}`;
        if (
            MONITOR_KINDS[monitor.type].source === "page" &&
            delivery.name !== events.monitorUp.name &&
            monitor.state === "down" &&
            p.incidentId !== current
        )
            return;
        const who = { id: monitor.id, name: p.name, url: targetOf(monitor) };
        // An up that only means the alerts went quiet must not read like a recovery.
        const [incident] = (yield* q(() =>
            db
                .select({ note: incidents.note, reason: incidents.reason })
                .from(incidents)
                .where(and(eq(incidents.id, p.incidentId), eq(incidents.orgId, p.orgId))),
        )) as { note: string; reason: string }[];
        const reminder = delivery.name === events.monitorReminder.name;
        const notice: Notice =
            delivery.name === events.monitorUp.name
                ? upNotice(who, p.durationMs, p.at, incident)
                : {
                      ...downNotice(
                          who,
                          reminder && !isUnreadable(p.reason)
                              ? `${p.reason} (still down)`
                              : p.reason,
                          p.at,
                          reminder,
                      ),
                      replaces: p.replaces,
                  };
        const recovered = delivery.name === events.monitorUp.name;
        const told = rows.filter((channel) => !recovered || channel.sendOnRecovery);
        if (told.length === 0) return;
        if (!(yield* (yield* Pace).turn)) {
            yield* giveBack(db, delivery.deliveryId);
            return yield* Effect.interrupt;
        }
        const notifier = yield* Notifier;

        const send = (key: string, channel: (typeof rows)[number], deadline: number) =>
            Effect.gen(function* (): Effect.fn.Return<Part["result"], unknown> {
                const sent = yield* q(() =>
                    db.select().from(notificationLog).where(eq(notificationLog.id, key)),
                );
                if ((sent as unknown[]).length > 0) return "skipped";
                const request = notifier.send(channel, notice);
                const result = yield* (
                    channel.kind === "apprise" ? within(deadline, request) : request
                ).pipe(
                    Effect.as("sent" as const),
                    Effect.catchTag("NotifyFailed", (e) => Effect.succeed(e)),
                );
                if (result === "sent")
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
                return result;
            });

        // One of the four slots for each channel. Its Apprise URLs share it, and one time limit that is far below
        // the delivery's 60 s claim.
        const slots = yield* Semaphore.make(4);
        const about = { monitor: { id: monitor.id, name: p.name }, location: null };
        const problems = yield* Effect.forEach(
            told,
            (channel) => {
                const parts = targets(delivery.deliveryId, channel, delivery.attempt);
                const all = Effect.flatMap(Clock.currentTimeMillis, (now) =>
                    Effect.forEach(
                        parts,
                        (part) =>
                            Effect.map(
                                send(part.key, part.channel, now + APPRISE_LIMIT_MS),
                                (result) => ({ ...part, result }),
                            ),
                        { concurrency: APPRISE_AT_ONCE },
                    ),
                );
                // Around the wait for a slot too: a channel that never gets one has not been told either.
                return keepLastFailure(
                    db,
                    (failure) => setLastFailure(db, channel, failure),
                    delivery.attempt,
                    parts.map((part) => part.key),
                    about,
                    slots.withPermit(all),
                );
            },
            { concurrency: "unbounded" },
        );
        const failures = problems
            .flat()
            .flatMap(({ channel, result }) =>
                typeof result === "string" ? [] : [`${channel.name}: ${result.reason}`],
            );
        // Failing the delivery retries it later; the log keeps the channels that already got it from hearing twice.
        if (failures.length > 0)
            return yield* Effect.fail(new NotifyFailed({ reason: failures.join("; ") }));
    },
});
