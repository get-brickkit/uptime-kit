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
    endedAs,
    manyNotice,
    Notifier,
    NotifyFailed,
    readerOf,
    upNotice,
    within,
    type MonitorState,
    type Notice,
} from "../../../notify";
import {
    alertKey,
    backoff,
    giveUp,
    handedOver,
    handOver,
    holdBack,
    logAll,
    loggedOf,
    mustWait,
    putBack,
    release,
    takeWaiting,
    wakeOne,
    type AlertPayload,
    type Later,
    type WaitingAlert,
} from "../../../waiting-alerts";
import { channels } from "../resources/channel/channels.table";
import { incidents } from "../resources/incident/incidents.table";
import { monitors } from "../resources/monitor/monitors.table";
import { notificationLog } from "../tables/notification-log.table";
import type { Pace as ChannelPace, Trouble, Went } from "../../../pace";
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
const LOOK_AGAIN_MS = 1000;
/** Below the minute after which Brick cuts a try off, so that a send that hangs ends as a failure. */
const SEND_LIMIT_MS = 50_000;
const LONG_WAIT_MS = 20_000;
/** Without an answer for so long, the channel counts as slow. */
const SLOW_MS = 2000;

type Channel = typeof channels.$inferSelect;
type Monitor = typeof monitors.$inferSelect;
type Outcome = "done" | Later;
type Told<A> = Effect.fn.Return<A, unknown, any>;

const isUp = (row: WaitingAlert) => row.name === events.monitorUp.name;

/** Late, after another incident took its place: it would speak of, and reopen, what is over. */
const isOver = (row: WaitingAlert, monitor: Monitor) =>
    MONITOR_KINDS[monitor.type].source === "page" &&
    !isUp(row) &&
    monitor.state === "down" &&
    row.payload.incidentId !== `${monitor.id}-${monitor.failingSince}`;

const endsOf = (db: any, rows: readonly WaitingAlert[]) =>
    q(async () => {
        if (rows.length === 0) return new Map<string, { note: string; reason: string }>();
        const found: { id: string; orgId: string; note: string; reason: string }[] = await db
            .select({
                id: incidents.id,
                orgId: incidents.orgId,
                note: incidents.note,
                reason: incidents.reason,
            })
            .from(incidents)
            .where(
                inArray(
                    incidents.id,
                    rows.map((row) => row.payload.incidentId),
                ),
            );
        return new Map(found.map((end) => [`${end.orgId} ${end.id}`, end]));
    });

const noticeOf = (db: any, row: WaitingAlert, monitor: Monitor) =>
    Effect.gen(function* () {
        const { name, payload: p } = row;
        const now = yield* Clock.currentTimeMillis;
        const who = { id: monitor.id, name: p.name, url: targetOf(monitor) };
        if (isUp(row)) {
            // An up that only means the alerts went quiet must not read like a recovery.
            const ends = yield* endsOf(db, [row]);
            return upNotice(who, p.durationMs, p.at, ends.get(`${p.orgId} ${p.incidentId}`), now);
        }
        const reminder = name === events.monitorReminder.name;
        const notice: Notice = {
            ...downNotice(who, p.reason, p.at, { reminder, since: p.since, now }),
            replaces: p.replaces,
        };
        return notice;
    });

/** Of `rows`, those that the channel is still to be told, with their monitors. */
const stillTold = (db: any, channel: Channel, rows: readonly WaitingAlert[]) =>
    Effect.gen(function* (): Told<{ row: WaitingAlert; monitor: Monitor }[]> {
        const ids = [...new Set(rows.map((row) => row.payload.monitorId))];
        const found = (yield* q(() =>
            db.select().from(monitors).where(inArray(monitors.id, ids)),
        )) as Monitor[];
        const monitorOf = new Map(found.map((m) => [m.id, m]));
        const logged = yield* loggedOf(db, channel.id, rows);
        return rows.flatMap((row) => {
            const monitor = monitorOf.get(row.payload.monitorId);
            return monitor !== undefined &&
                !logged.has(alertKey(row.id, channel.id)) &&
                monitor.orgId === channel.orgId &&
                monitor.channelIds.includes(channel.id) &&
                (!isUp(row) || channel.sendOnRecovery) &&
                !isOver(row, monitor)
                ? [{ row, monitor }]
                : [];
        });
    });

/** How the channel does, by what its Apprise URLs or its only address answered. */
export const wentOf = (results: readonly Part["result"][]): Went => {
    const failed = results.filter((result) => typeof result !== "string");
    const limits = failed.filter((e) => e.limited);
    if (limits.length > 0) {
        const waits = limits.flatMap((e) => e.limited!.waitMs ?? []);
        return { limited: waits.length > 0 ? Math.max(...waits) : undefined };
    }
    if (failed.length === 0 || results.includes("sent")) return "sent";
    if (failed.length < results.length || failed.every((e) => e.told === "some")) return "partly";
    return failed.some((e) => e.told === "maybe") ? "slow" : "failed";
};

/** What `lastFailure` adds to the reason. Null: it is not shown yet. */
export const shownAs = (trouble: Trouble | undefined, dead: boolean) =>
    trouble && trouble.giveUpBefore !== null ? ", for an hour" : dead || trouble?.show ? "" : null;

/** One send that the pace let begin. It has to end, also when it is cut off or the database fails. */
const makeTurn = (pace: ChannelPace, id: string, ended: (trouble: Trouble) => void = () => {}) => {
    let open = true;
    let spoke = false;
    const turn = {
        speak: () => {
            spoke = true;
            pace.speak(id);
        },
        done: (went: Went) => {
            open = false;
            const trouble = pace.done(id, went, spoke);
            ended(trouble);
            return trouble;
        },
        cancel: () => {
            if (open) pace.cancel(id);
            open = false;
        },
        cutOff: () => void (open && turn.done("failed")),
    };
    return turn;
};
type Turn = ReturnType<typeof makeTurn>;

const inTime = <A, R>(send: Effect.Effect<A, NotifyFailed, R>) =>
    Effect.timeoutOrElse(send, {
        duration: SEND_LIMIT_MS,
        orElse: () =>
            Effect.fail(
                new NotifyFailed({
                    reason: `timed out after ${SEND_LIMIT_MS / 1000}s`,
                    told: "maybe",
                }),
            ),
    });

/**
 * The alert goes back until the channel works. A channel that fails uses up one try of it, and not one for each time. A
 * slow one may have the alert, so each try counts, and the others do not wait for it.
 */
const waitForChannel = (
    pace: ChannelPace,
    channel: Channel,
    row: WaitingAlert,
    went: Went,
    { far }: Trouble,
    reason: string,
    now: number,
): Later => {
    const slow = went === "slow";
    const counts =
        slow || (went === "failed" && pace.uses(channel.id, alertKey(row.id, channel.id)));
    const again = now + backoff(row.attempts);
    return {
        at: slow ? Math.max(far, again) : far,
        counts,
        reason,
        dead: counts && row.attempts >= ALERT_ATTEMPTS,
        ...(slow ? { set: { notBefore: again } } : {}),
    };
};

/** One alert about one monitor. */
const tellOne = (
    db: any,
    pace: ChannelPace,
    channel: Channel,
    row: WaitingAlert,
    monitor: Monitor,
    turn: Turn,
) =>
    Effect.gen(function* (): Told<Outcome> {
        const parts = targets(row.id, channel, row.attempts);
        const keys = parts.map((part) => part.key);
        const found = (yield* q(() =>
            db
                .select({ id: notificationLog.id })
                .from(notificationLog)
                .where(inArray(notificationLog.id, keys)),
        )) as { id: string }[];
        const logged = new Set(found.map(({ id }) => id));
        if (logged.size === parts.length) {
            turn.cancel();
            return "done";
        }
        const notifier = yield* Notifier;
        const notice = yield* noticeOf(db, row, monitor);
        const start = yield* Clock.currentTimeMillis;
        const send = (part: (typeof parts)[number]) =>
            Effect.gen(function* (): Told<Part["result"]> {
                if (logged.has(part.key)) return "skipped";
                const request = (mark: () => void = () => {}) => {
                    let isOut = false;
                    const watch = Effect.gen(function* () {
                        do yield* Effect.sleep(SLOW_MS);
                        while (!isOut);
                        pace.hangs(channel.id);
                        yield* passOn(db, pace, channel);
                        return yield* Effect.never;
                    });
                    const sending = notifier.send(part.channel, notice, () => {
                        isOut = true;
                        mark();
                    });
                    return Effect.raceFirst(sending, watch);
                };
                const result = yield* (
                    channel.kind === "apprise"
                        ? within(start + APPRISE_LIMIT_MS, request)
                        : inTime(request())
                ).pipe(
                    Effect.as("sent" as const),
                    Effect.catchTag("NotifyFailed", (e) => Effect.succeed(e)),
                );
                if (result === "sent")
                    yield* q(() =>
                        db
                            .insert(notificationLog)
                            .values({
                                id: part.key,
                                channelId: channel.id,
                                monitorId: monitor.id,
                                event: row.name,
                            })
                            .onConflictDoNothing(),
                    );
                return result;
            });
        let trouble: Trouble | undefined;
        let outcome: Outcome = "done";
        const judge = (results: readonly (Part & { channel: Channel })[]) => {
            const went = wentOf(results.map(({ result }) => result));
            const now = pace.now();
            trouble = turn.done(went);
            const problems = results.flatMap(({ channel: { name }, result }) =>
                typeof result === "string" ? [] : [`${name}: ${result.reason}`],
            );
            if (problems.length === 0) return;
            const reason = problems.join("; ");
            if (went !== "sent" && went !== "partly") {
                outcome = waitForChannel(pace, channel, row, went, trouble, reason, now);
                return;
            }
            // Only some of the Apprise URLs fail, so the alert goes to them again in its own time.
            trouble = undefined;
            const at = now + backoff(row.attempts);
            const dead = row.attempts >= ALERT_ATTEMPTS;
            outcome = { at, counts: true, reason, dead, set: { notBefore: at } };
        };
        yield* keepLastFailure(
            db,
            (failure) => setLastFailure(db, channel, failure),
            row.attempts,
            keys,
            { monitor: { id: monitor.id, name: row.payload.name }, location: null },
            Effect.forEach(
                parts,
                (part) => Effect.map(send(part), (result) => ({ ...part, result })),
                { concurrency: APPRISE_AT_ONCE },
            ).pipe(Effect.tap((results) => Effect.sync(() => judge(results)))),
            () => shownAs(trouble, outcome !== "done" && outcome.dead === true),
        );
        return outcome;
    });

/** One message for all of `rows`. Those that this server took from the outbox are `others`. */
const tellMany = (
    db: any,
    pace: ChannelPace,
    channel: Channel,
    self: WaitingAlert,
    others: WaitingAlert[],
    claimedAt: Date,
    turn: Turn,
) =>
    Effect.gen(function* (): Told<Outcome> {
        const current = (yield* stillTold(db, channel, [self, ...others])).map(
            ({ row, monitor }) => ({
                ...row,
                monitor,
            }),
        );
        const isCurrent = new Set(current.map((row) => row.id));
        // A monitor that went down and came back while it waited is up.
        const latest = new Map<string, (typeof current)[number]>();
        for (const row of current) {
            const other = latest.get(row.payload.monitorId);
            if (!other || other.payload.at <= row.payload.at)
                latest.set(row.payload.monitorId, row);
        }
        yield* release(
            db,
            others.filter((row) => !isCurrent.has(row.id)),
            claimedAt,
            "delivered",
        );
        const last = [...latest.values()].sort((a, b) => a.payload.at - b.payload.at);
        if (last.length === 0) {
            turn.cancel();
            return "done";
        }
        const ends = yield* endsOf(db, last.filter(isUp));
        const states = last.map((row) => {
            const { orgId, incidentId, name, reason } = row.payload;
            const state: MonitorState = isUp(row)
                ? endedAs(ends.get(`${orgId} ${incidentId}`))
                : isUnreadable(reason)
                  ? "unreadable"
                  : "down";
            return { row, name, state };
        });
        const { notice, named } =
            last.length === 1
                ? { notice: yield* noticeOf(db, last[0]!, last[0]!.monitor), named: [] }
                : manyNotice(
                      states,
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
                      last.at(-1)!.payload.at,
                  );
        const fail = (row: WaitingAlert, reason: string) =>
            Effect.flatMap(Clock.currentTimeMillis, (at) =>
                setLastFailure(db, channel, {
                    at,
                    reason,
                    monitor: { id: row.payload.monitorId, name: row.payload.name },
                    location: null,
                }),
            );
        turn.speak();
        const e = yield* inTime((yield* Notifier).send(channel, notice)).pipe(
            Effect.onInterrupt(() => {
                const lost = current.find((row) => row.attempts >= ALERT_ATTEMPTS);
                return lost ? fail(lost, UNFINISHED) : Effect.void;
            }),
            Effect.as(null),
            Effect.catchTag("NotifyFailed", (failure) => Effect.succeed(failure)),
        );
        if (e === null) {
            turn.done("sent");
            yield* logAll(db, channel.id, current);
            yield* release(db, others, claimedAt, "delivered");
            yield* setLastFailure(db, channel, null);
            return "done";
        }
        const splits = named.length > 0 && (e.rejected || (e.broken && pace.brokeMany(channel.id)));
        const went = e.limited
            ? { limited: e.limited.waitMs }
            : splits
              ? "rejected"
              : e.told === "maybe"
                ? "slow"
                : "failed";
        const trouble = turn.done(went);
        const then = pace.now();
        const { reason } = e;
        // One of the names may be what the service does not take, so those that had theirs in the message go alone.
        const suspects = new Set(
            went === "rejected" ? named.map(({ row }) => row.payload.monitorId) : [],
        );
        const laters = new Map(
            current.map((row) => {
                const later = waitForChannel(pace, channel, row, went, trouble, reason, then);
                return [
                    row.id,
                    suspects.has(row.payload.monitorId)
                        ? { ...later, set: { alone: true } }
                        : later,
                ];
            }),
        );
        const alike = Map.groupBy(
            others.filter((row) => isCurrent.has(row.id)),
            (row) => JSON.stringify(laters.get(row.id)),
        );
        for (const rows of alike.values())
            yield* release(db, rows, claimedAt, laters.get(rows[0]!.id)!);
        const dead = current.find((row) => laters.get(row.id)!.dead);
        const shown = e.permanent ? "" : shownAs(trouble, dead !== undefined);
        if (shown !== null) yield* fail(dead ?? self, reason + shown);
        return laters.get(self.id) ?? "done";
    });

/**
 * After every send and every alert that went back: wakes the next one that waits, and gives up those that have waited
 * an hour. When it fails, they come by themselves a little later.
 */
export const passOn = (
    db: any,
    pace: ChannelPace,
    channel: Pick<Channel, "id" | "kind">,
    trouble?: Trouble,
    reason = "",
) =>
    Effect.gen(function* () {
        if (trouble && trouble.giveUpBefore !== null) {
            const before = trouble.giveUpBefore;
            const gone = yield* giveUp(db, channel.id, before, `${reason}, for an hour`);
            pace.forget(
                channel.id,
                gone.map((row) => alertKey(row.id, channel.id)),
            );
        }
        for (;;) {
            const next = pace.next(channel.id, readerOf(channel.kind));
            if (!next) return;
            if (next.wait > LONG_WAIT_MS) yield* holdBack(db, channel.id, next.at);
            const woken = yield* wakeOne(db, channel.id, next.at);
            // An alert that went back meanwhile was too late to be seen, and left it to this one.
            if (woken === "nobody" && !pace.nobody(channel.id, next.parked)) continue;
            // Somebody took it just now, and will pass on.
            if (woken === "taken") pace.left(channel.id);
            if (typeof woken === "number") pace.leads(channel.id, woken);
            return;
        }
    }).pipe(
        Effect.catch(() =>
            Effect.logWarning(`Could not wake the alerts that wait for channel ${channel.id}`),
        ),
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
        const pace = yield* Pace;
        const p = delivery.payload as AlertPayload;
        const self: WaitingAlert = {
            id: delivery.deliveryId,
            name: delivery.name,
            payload: p,
            attempts: delivery.attempt,
        };
        const waited = p.channelId !== undefined;
        const [monitor] = (yield* q(() =>
            db
                .select()
                .from(monitors)
                .where(and(eq(monitors.id, p.monitorId), eq(monitors.orgId, p.orgId))),
        )) as Monitor[];
        const wanted = [
            ...new Set([...(monitor?.channelIds ?? []), ...(waited ? [p.channelId!] : [])]),
        ];
        const rows = (yield* q(() =>
            wanted.length === 0
                ? Promise.resolve([])
                : db
                      .select()
                      .from(channels)
                      .where(and(inArray(channels.id, wanted), eq(channels.orgId, p.orgId))),
        )) as Channel[];
        const told = rows.filter(
            (channel) =>
                monitor !== undefined &&
                monitor.channelIds.includes(channel.id) &&
                !isOver(self, monitor) &&
                (!isUp(self) || channel.sendOnRecovery) &&
                (!waited || p.channelId === channel.id),
        );
        if (told.length === 0) {
            const own = rows.find((channel) => channel.id === p.channelId);
            if (own) {
                pace.left(own.id);
                yield* passOn(db, pace, own);
            }
            return;
        }

        const tellChannel = (
            channel: Channel,
            settle: (later: Later) => Effect.Effect<unknown, unknown>,
        ) =>
            Effect.gen(function* (): Told<void> {
                const reader = readerOf(channel.kind);
                let trouble: Trouble | undefined;
                let reason = "";
                const newTurn = () => makeTurn(pace, channel.id, (latest) => (trouble = latest));
                const keep = (outcome: Outcome) => {
                    if (outcome === "done") return;
                    if (outcome.reason) reason = outcome.reason;
                    pace.waits(channel.id);
                };

                /** For programs: more alerts that wait go with this one, each by itself. */
                const takeAlong = Effect.gen(function* (): Told<void> {
                    const turns = Array.from({ length: pace.more(channel.id, reader) }, newTurn);
                    if (turns.length === 0) return;
                    const claimedAt = new Date(yield* Clock.currentTimeMillis);
                    yield* Effect.gen(function* (): Told<void> {
                        const most = turns.length;
                        const others = yield* takeWaiting(db, channel.id, claimedAt, pace.now(), {
                            most,
                        });
                        const still = yield* stillTold(db, channel, others);
                        const ids = new Set(still.map(({ row }) => row.id));
                        yield* release(
                            db,
                            others.filter((row) => !ids.has(row.id)),
                            claimedAt,
                            "delivered",
                        );
                        const mine = turns.splice(0, still.length);
                        for (const turn of turns) turn.cancel();
                        const sends = Effect.forEach(
                            still,
                            ({ row, monitor }, i) =>
                                Effect.gen(function* () {
                                    const outcome = yield* tellOne(
                                        db,
                                        pace,
                                        channel,
                                        row,
                                        monitor,
                                        mine[i]!,
                                    );
                                    yield* release(
                                        db,
                                        [row],
                                        claimedAt,
                                        outcome === "done" ? "delivered" : outcome,
                                    );
                                    keep(outcome);
                                }).pipe(
                                    Effect.onError(() => Effect.sync(mine[i]!.cutOff)),
                                    // Brick hands it out again, as after a crash.
                                    Effect.catch((error) =>
                                        Effect.logError(
                                            `[uptime] Alert ${row.id} is tried again`,
                                            error,
                                        ),
                                    ),
                                ),
                            { concurrency: "unbounded", discard: true },
                        );
                        // While these are on their way, more may follow: the service can be slow.
                        const more = still.length > 0 ? passOn(db, pace, channel) : Effect.void;
                        yield* Effect.all([sends, more], { concurrency: "unbounded" });
                    }).pipe(
                        Effect.onError(() =>
                            Effect.sync(() => turns.forEach((turn) => turn.cancel())),
                        ),
                    );
                }).pipe(
                    Effect.catch((error) =>
                        Effect.logError("[uptime] Could not take the alerts that wait", error),
                    ),
                );

                const tell = (turn: Turn) =>
                    Effect.gen(function* (): Told<Outcome> {
                        const key = alertKey(self.id, channel.id);
                        const ends = targets(self.id, channel, 1).map((part) =>
                            part.key.slice(key.length),
                        );
                        const now = yield* Clock.currentTimeMillis;
                        if (yield* mustWait(db, channel.id, self, ends)) {
                            turn.cancel();
                            const again = pace.now() + LOOK_AGAIN_MS;
                            return { at: again, counts: false, set: { notBefore: again } };
                        }
                        const one = tellOne(db, pace, channel, self, monitor!, turn);
                        // Only one that was woken looks for others: the first alerts go out as they come.
                        if (!waited || p.alone) return yield* one;
                        if (reader === "people" && pace.single(channel.id)) return yield* one;
                        if (reader === "programs") {
                            const [exit] = yield* Effect.all([Effect.exit(one), takeAlong], {
                                concurrency: "unbounded",
                            });
                            // The one that was woken meanwhile may have been among them.
                            pace.left(channel.id);
                            return yield* exit;
                        }
                        const claimedAt = new Date(now);
                        const options = { speaker: self.id, least: MANY };
                        const others = yield* takeWaiting(
                            db,
                            channel.id,
                            claimedAt,
                            pace.now(),
                            options,
                        );
                        return yield* others.length > 0
                            ? tellMany(db, pace, channel, self, others, claimedAt, turn)
                            : one;
                    }).pipe(Effect.onError(() => Effect.sync(turn.cutOff)));

                pace.settings(channel.id, JSON.stringify(channel.config));
                const refused = pace.begin(channel.id, reader, waited);
                const outcome: Outcome = refused
                    ? { at: refused.far, counts: false }
                    : yield* tell(newTurn());
                if (outcome !== "done") {
                    yield* settle(outcome);
                    if (outcome.reason)
                        yield* Effect.logError(
                            `[uptime] Alert not sent (attempt ${delivery.attempt}): ${outcome.reason}`,
                        );
                }
                keep(outcome);
                yield* passOn(db, pace, channel, trouble, reason);
            });

        const [only] = told;
        if (rows.length === 1 || waited) {
            let later = false;
            yield* tellChannel(only!, (outcome) => {
                later = true;
                return putBack(db, self, outcome, only!.id);
            });
            // The row says already what becomes of it, and Brick must not mark it as delivered.
            return later ? yield* Effect.interrupt : undefined;
        }
        const handed = yield* handedOver(
            db,
            self.id,
            told.map((channel) => channel.id),
        );
        // At once, so that a channel that hangs does not hold up the others.
        yield* Effect.forEach(
            told.filter((channel) => !handed.has(channel.id)),
            (channel) => tellChannel(channel, (later) => handOver(db, self, channel.id, later)),
            { concurrency: "unbounded", discard: true },
        );
    },
});
