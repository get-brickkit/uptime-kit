import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { Clock, Effect } from "effect";
import { appriseUrls } from "../../../channels";
import {
    ALERT_ATTEMPTS,
    keepLastFailure,
    setLastFailure,
    UNFINISHED,
    type Part,
} from "../../../last-failure";
import { targetOf } from "../../../logic";
import {
    APPRISE_AT_ONCE,
    APPRISE_LIMIT_MS,
    downNotice,
    manyNotice,
    Notifier,
    NotifyFailed,
    readerOf,
    upNotice,
    within,
    type Notice,
} from "../../../notify";
import {
    alertKey,
    backoff,
    GIVE_UP_MS,
    handedOver,
    handOver,
    logAll,
    loggedOf,
    mustWait,
    putBack,
    release,
    takeWaiting,
    type AlertPayload,
    type WaitingAlert,
} from "../../../waiting-alerts";
import { channels } from "../resources/channel/channels.table";
import { incidents } from "../resources/incident/incidents.table";
import { monitors } from "../resources/monitor/monitors.table";
import { notificationLog } from "../tables/notification-log.table";
import type { Went } from "../../../pace";
import { q } from "../shared";
import { MONITOR_KINDS } from "../../../../web/shared/monitor-types";
import { isUnreadable } from "../../../../web/shared/status-page";
import { Db, Pace, Settings } from "../context";
import { uptime } from "../uptime.service";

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
    const key = alertKey(deliveryId, channel.id);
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

/** More than these wait for a channel that people read: they get one message. */
const MANY = 5;
/** The one that speaks for the others comes first. */
const HEAD_START_MS = 2000;
const LOOK_AGAIN_MS = 1000;

type Channel = typeof channels.$inferSelect;
type Monitor = typeof monitors.$inferSelect;
/** Tells the pace how the send went, and gives back when the channel may be asked again. */
type Done = (went: Went, now: number) => number;
/** How it went with one channel. */
type Outcome = "done" | { later: number } | NotifyFailed;

const isUp = (row: WaitingAlert) => row.name === events.monitorUp.name;
const tooOld = (row: WaitingAlert, now: number) => now - row.payload.at >= GIVE_UP_MS;
const givenUp = (e: NotifyFailed) =>
    new NotifyFailed({ reason: `${e.reason}, for an hour`, limited: e.limited, permanent: true });
const isGivenUp = (e: NotifyFailed) => e.permanent === true && e.limited !== undefined;

/** Late, after another incident took its place: it would speak of, and reopen, what is over. */
const isOver = (row: WaitingAlert, monitor: Monitor) =>
    MONITOR_KINDS[monitor.type].source === "page" &&
    !isUp(row) &&
    monitor.state === "down" &&
    row.payload.incidentId !== `${monitor.id}-${monitor.failingSince}`;

const noticeOf = (db: any, { name, payload: p }: WaitingAlert, monitor: Monitor) =>
    Effect.gen(function* () {
        const who = { id: monitor.id, name: p.name, url: targetOf(monitor) };
        if (name === events.monitorUp.name) {
            // An up that only means the alerts went quiet must not read like a recovery.
            const [incident] = (yield* q(() =>
                db
                    .select({ note: incidents.note, reason: incidents.reason })
                    .from(incidents)
                    .where(and(eq(incidents.id, p.incidentId), eq(incidents.orgId, p.orgId))),
            )) as { note: string; reason: string }[];
            return upNotice(who, p.durationMs, p.at, incident);
        }
        const reminder = name === events.monitorReminder.name;
        const reason = reminder && !isUnreadable(p.reason) ? `${p.reason} (still down)` : p.reason;
        const notice: Notice = {
            ...downNotice(who, reason, p.at, reminder),
            replaces: p.replaces,
        };
        return notice;
    });

/** One message for all of `rows`. Those that this server took from the outbox are `others`. */
const tellMany = (
    db: any,
    channel: Channel,
    self: WaitingAlert,
    others: WaitingAlert[],
    claimedAt: Date,
    speak: () => void,
    done: Done,
) =>
    Effect.gen(function* (): Effect.fn.Return<Outcome, unknown, any> {
        const rows = [self, ...others];
        const ids = [...new Set(rows.map((row) => row.payload.monitorId))];
        const found = (yield* q(() =>
            db.select().from(monitors).where(inArray(monitors.id, ids)),
        )) as Monitor[];
        const monitorOf = new Map(found.map((m) => [m.id, m]));
        const logged = yield* loggedOf(db, channel.id, rows);
        const current = rows.filter((row) => {
            const monitor = monitorOf.get(row.payload.monitorId);
            return (
                monitor !== undefined &&
                !logged.has(alertKey(row.id, channel.id)) &&
                monitor.orgId === channel.orgId &&
                monitor.channelIds.includes(channel.id) &&
                (!isUp(row) || channel.sendOnRecovery) &&
                !isOver(row, monitor)
            );
        });
        // A monitor that went down and came back while it waited is up.
        const latest = new Map<string, WaitingAlert>();
        for (const row of current) {
            const other = latest.get(row.payload.monitorId);
            if (!other || other.payload.at <= row.payload.at)
                latest.set(row.payload.monitorId, row);
        }
        const deliver = release(db, others, claimedAt, { status: "delivered" });
        const states = [...latest.values()].sort((a, b) => a.payload.at - b.payload.at);
        if (states.length === 0) {
            done("sent", yield* Clock.currentTimeMillis);
            yield* deliver;
            return "done";
        }
        speak();
        const down = states.filter((row) => !isUp(row));
        const names = (list: WaitingAlert[]) => list.map((row) => row.payload.name);
        const notice =
            states.length === 1
                ? yield* noticeOf(db, states[0]!, monitorOf.get(states[0]!.payload.monitorId)!)
                : manyNotice(
                      {
                          down: names(down.filter((row) => !isUnreadable(row.payload.reason))),
                          unreadable: names(down.filter((row) => isUnreadable(row.payload.reason))),
                          up: names(states.filter(isUp)),
                      },
                      (yield* Settings).baseURL,
                      // The same for a retry of the same alerts, so that a Matrix room does not get them twice.
                      createHash("sha256")
                          .update(
                              current
                                  .map((row) => row.id)
                                  .sort()
                                  .join(),
                          )
                          .digest("hex")
                          .slice(0, 16),
                      states.at(-1)!.payload.at,
                  );
        const result = yield* (yield* Notifier).send(channel, notice).pipe(
            Effect.onInterrupt(() =>
                self.attempts < ALERT_ATTEMPTS
                    ? Effect.void
                    : Effect.flatMap(Clock.currentTimeMillis, (at) =>
                          setLastFailure(db, channel, {
                              at,
                              reason: UNFINISHED,
                              monitor: { id: self.payload.monitorId, name: self.payload.name },
                              location: null,
                          }),
                      ),
            ),
            Effect.as(null),
            Effect.catchTag("NotifyFailed", (e) => Effect.succeed(e)),
        );
        const then = yield* Clock.currentTimeMillis;
        if (result === null) {
            done("sent", then);
            yield* logAll(db, channel.id, current);
            yield* deliver;
            yield* setLastFailure(db, channel, null);
            return "done";
        }
        const { reason, limited } = result;
        const until = done(limited ? { limited: limited.waitMs } : "failed", then);
        const isLost = (row: WaitingAlert) =>
            limited ? tooOld(row, then) : row.attempts >= ALERT_ATTEMPTS;
        // A new alert that finds the channel broken must not use up the tries of those that wait for their next one.
        const early = (row: WaitingAlert) =>
            !limited &&
            row.attempts > 1 &&
            row.availableAt!.getTime() > claimedAt.getTime() + HEAD_START_MS;
        yield* release(db, others.filter(early), claimedAt, { status: "pending", at: null });
        const tried = others.filter((row) => !early(row));
        const lost = tried.filter(isLost);
        const final = limited ? givenUp(result) : result;
        yield* release(db, lost, claimedAt, { status: "dead", reason: final.reason });
        yield* release(
            db,
            tried.filter((row) => !isLost(row)),
            claimedAt,
            {
                status: "pending",
                at: (limited ? until : then) + HEAD_START_MS,
                reason,
                counts: !limited,
            },
        );
        const gone = isLost(self) || result.permanent ? self : lost[0];
        if (gone)
            yield* setLastFailure(db, channel, {
                at: then,
                reason: final.reason,
                monitor: { id: gone.payload.monitorId, name: gone.payload.name },
                location: null,
            });
        return isLost(self) ? final : limited ? { later: until } : result;
    });

/**
 * Delivery is at least once: each send is logged under `<delivery id>:<channel id>` (plus a hash of each Apprise URL),
 * and a retry skips what is logged.
 */
export const notify = uptime.listener({
    name: "notify",
    on: [events.monitorDown, events.monitorReminder, events.monitorUp],
    maxAttempts: ALERT_ATTEMPTS,
    errors: [NotifyFailed],
    retry: (e) => (e._tag === "NotifyFailed" && isGivenUp(e) ? "dead" : "retry"),
    run: function* (delivery) {
        const db = yield* Db;
        const p = delivery.payload as AlertPayload;
        const self: WaitingAlert = {
            id: delivery.deliveryId,
            name: delivery.name,
            payload: p,
            attempts: delivery.attempt,
        };
        const [monitor] = (yield* q(() =>
            db
                .select()
                .from(monitors)
                .where(and(eq(monitors.id, p.monitorId), eq(monitors.orgId, p.orgId))),
        )) as Monitor[];
        if (!monitor || monitor.channelIds.length === 0 || isOver(self, monitor)) return;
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
        )) as Channel[];
        const told = rows.filter(
            (channel) =>
                (!isUp(self) || channel.sendOnRecovery) &&
                (p.channelId === undefined || p.channelId === channel.id),
        );
        if (told.length === 0) return;
        const notifier = yield* Notifier;
        const pace = yield* Pace;
        const about = { monitor: { id: monitor.id, name: p.name }, location: null };

        const sendOne = (
            channel: Channel,
            parts: ReturnType<typeof targets>,
            logged: Set<string>,
            done: Done,
        ) =>
            Effect.gen(function* (): Effect.fn.Return<Outcome, unknown, any> {
                const notice = yield* noticeOf(db, self, monitor);
                const start = yield* Clock.currentTimeMillis;
                const limits: NotifyFailed[] = [];
                let later = false;
                const send = (part: (typeof parts)[number]) =>
                    Effect.gen(function* (): Effect.fn.Return<Part["result"], unknown> {
                        if (logged.has(part.key)) return "skipped";
                        const request = notifier.send(part.channel, notice);
                        const result = yield* (
                            channel.kind === "apprise"
                                ? within(start + APPRISE_LIMIT_MS, request)
                                : request
                        ).pipe(
                            Effect.as("sent" as const),
                            Effect.catchTag("NotifyFailed", (e) => Effect.succeed(e)),
                        );
                        if (result === "sent") {
                            yield* q(() =>
                                db
                                    .insert(notificationLog)
                                    .values({
                                        id: part.key,
                                        channelId: channel.id,
                                        monitorId: monitor.id,
                                        event: delivery.name,
                                    })
                                    .onConflictDoNothing(),
                            );
                            return result;
                        }
                        if (!result.limited) return result;
                        limits.push(result);
                        if (tooOld(self, yield* Clock.currentTimeMillis)) return givenUp(result);
                        later = true;
                        return "limited";
                    });
                const results = yield* keepLastFailure(
                    db,
                    (failure) => setLastFailure(db, channel, failure),
                    delivery.attempt,
                    parts.map((part) => part.key),
                    about,
                    Effect.forEach(
                        parts,
                        (part) => Effect.map(send(part), (result) => ({ ...part, result })),
                        { concurrency: APPRISE_AT_ONCE },
                    ),
                );
                const now = yield* Clock.currentTimeMillis;
                const problems = results.flatMap(({ channel: { name }, result }) =>
                    typeof result === "string" ? [] : [{ name, result }],
                );
                const waits = limits.flatMap((e) => e.limited!.waitMs ?? []);
                const until = done(
                    limits.length > 0
                        ? { limited: waits.length > 0 ? Math.max(...waits) : undefined }
                        : // An Apprise URL that hangs does not slow down the others.
                          problems.length === results.length
                          ? "failed"
                          : "sent",
                    now,
                );
                // Together with a refusal, a failure of another Apprise URL uses up no try either: they share the row.
                if (later) return { later: until };
                if (problems.length > 0) {
                    const all = problems.every(({ result }) => isGivenUp(result));
                    return new NotifyFailed({
                        reason: problems
                            .map(({ name, result }) => `${name}: ${result.reason}`)
                            .join("; "),
                        ...(all ? { permanent: true, limited: problems[0]!.result.limited } : {}),
                    });
                }
                return "done";
            });

        const tell = (channel: Channel) =>
            Effect.gen(function* (): Effect.fn.Return<Outcome, unknown, any> {
                const parts = targets(self.id, channel, delivery.attempt);
                const sent = (yield* q(() =>
                    db
                        .select({ id: notificationLog.id })
                        .from(notificationLog)
                        .where(
                            inArray(
                                notificationLog.id,
                                parts.map((part) => part.key),
                            ),
                        ),
                )) as { id: string }[];
                if (sent.length === parts.length) return "done";
                const key = alertKey(self.id, channel.id);
                const ends = parts.map((part) => part.key.slice(key.length));
                if (yield* mustWait(db, channel.id, self, ends))
                    return { later: (yield* Clock.currentTimeMillis) + LOOK_AGAIN_MS };
                const reader = readerOf(channel.kind);
                const now = yield* Clock.currentTimeMillis;
                const later = pace.begin(channel.id, reader, p.channelId !== undefined, now);
                if (later !== null) return { later };
                const claimedAt = new Date(now);
                let ended = false;
                let spoke = false;
                const speak = () => {
                    spoke = true;
                    pace.many(channel.id);
                };
                const done: Done = (went, at) => {
                    ended = true;
                    return pace.done(channel.id, went, at, spoke);
                };
                return yield* Effect.gen(function* () {
                    const others =
                        reader === "people"
                            ? yield* takeWaiting(db, channel.id, self.id, MANY, claimedAt)
                            : [];
                    return yield* others.length > 0
                        ? tellMany(db, channel, self, others, claimedAt, speak, done)
                        : sendOne(channel, parts, new Set(sent.map((row) => row.id)), done);
                }).pipe(
                    // Cut off, or the database failed: nobody else says that it ended.
                    Effect.onError(() => Effect.sync(() => ended || done("failed", now))),
                );
            });

        const [only] = told;
        if (rows.length === 1 || p.channelId !== undefined) {
            const outcome = yield* tell(only!);
            if (outcome === "done") return;
            if (outcome instanceof NotifyFailed) return yield* Effect.fail(outcome);
            yield* putBack(db, self, outcome.later, only!.id);
            return yield* Effect.interrupt;
        }
        const handed = yield* handedOver(
            db,
            self.id,
            told.map((channel) => channel.id),
        );
        // At once, so that a channel that hangs does not hold up the others.
        const problems = yield* Effect.forEach(
            told.filter((channel) => !handed.has(channel.id)),
            (channel) =>
                Effect.gen(function* () {
                    const outcome = yield* tell(channel);
                    if (outcome === "done") return [];
                    if (!(outcome instanceof NotifyFailed)) {
                        yield* handOver(db, self, channel.id, outcome.later);
                        return [];
                    }
                    const { reason } = outcome;
                    const dead = isGivenUp(outcome) || delivery.attempt >= ALERT_ATTEMPTS;
                    const at = (yield* Clock.currentTimeMillis) + backoff(delivery.attempt);
                    yield* handOver(db, self, channel.id, at, { reason, dead });
                    return [reason];
                }),
            { concurrency: "unbounded" },
        );
        const reasons = problems.flat();
        if (reasons.length > 0)
            yield* Effect.logError(
                `[uptime] Alert not sent (attempt ${delivery.attempt}): ${reasons.join("; ")}`,
            );
    },
});
