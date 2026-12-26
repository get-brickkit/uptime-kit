import { and, eq, inArray, lt, ne, sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import { q } from "./services/uptime/shared";
import { notificationLog } from "./services/uptime/tables/notification-log.table";
import { outbox } from "./services/uptime/tables/outbox.table";

/**
 * Alerts that wait stay in Brick's outbox. Waiting there takes none of its slots, so a slow channel holds up nobody. An
 * event is one row for all channels of its monitor. A channel that has to wait or that failed gets a row of its own,
 * with its own tries, or takes over the row when it is the only one. Those that wait are due far in the future, and
 * whoever is done with the channel wakes one of them.
 */
export interface AlertPayload {
    orgId: string;
    monitorId: string;
    name: string;
    incidentId: string;
    since: number;
    at: number;
    /** Down and reminder. */
    reason: string;
    replaces?: boolean;
    /** Up. */
    durationMs: number;
    /** Only for this channel. */
    channelId?: string;
    /** A service took no message that named this one among others, so it goes by itself. */
    alone?: boolean;
    /** Not woken before: the service may have it, or some of the Apprise URLs, and it has its own tries. */
    notBefore?: number;
}
export interface WaitingAlert {
    id: string;
    name: string;
    payload: AlertPayload;
    attempts: number;
}
/** Postgres takes 65,535 values in one statement. */
const MOST_AT_ONCE = 5000;

/** What an alert to a channel is logged under. A row of its own has it as its id. */
export const alertKey = (id: string, channelId: string) =>
    id.endsWith(`:${channelId}`) ? id : `${id}:${channelId}`;

const mine = (row: Pick<WaitingAlert, "id" | "attempts">) =>
    // The number of tries too: after a slow minute, the row can be in the hands of another server.
    and(eq(outbox.id, row.id), eq(outbox.status, "claimed"), eq(outbox.attempts, row.attempts));

/** What becomes of an alert that was not told. */
export interface Later {
    at: number;
    /** This try is used up. Brick counts one when it hands an event out, also when none was made. */
    counts: boolean;
    reason?: string;
    /** No try is left. */
    dead?: boolean;
    set?: Pick<AlertPayload, "alone" | "notBefore">;
}
const attemptsAfter = (row: Pick<WaitingAlert, "attempts">, { counts }: Later) =>
    counts ? row.attempts : row.attempts - 1;

/** Puts an alert back into the outbox. */
export const putBack = (
    db: any,
    row: Pick<WaitingAlert, "id" | "attempts">,
    later: Later,
    channelId?: string,
) =>
    q(() =>
        db
            .update(outbox)
            .set({
                status: later.dead ? "dead" : "pending",
                claimedAt: null,
                attempts: attemptsAfter(row, later),
                availableAt: new Date(later.at),
                ...(later.reason === undefined ? {} : { lastError: later.reason }),
                payload: sql`${outbox.payload} || ${JSON.stringify({ ...(channelId === undefined ? {} : { channelId }), ...later.set })}::jsonb`,
            })
            .where(mine(row)),
    );

/** Gives one channel of an event a row of its own. */
export const handOver = (
    db: any,
    row: Pick<WaitingAlert, "id" | "attempts">,
    channelId: string,
    later: Later,
) =>
    q(() =>
        db.execute(sql`
            insert into ${outbox} (id, event_id, listener, name, payload, trace_id, source, occurred_at, status, attempts, last_error, available_at)
            select ${alertKey(row.id, channelId)}::text, event_id, listener, name,
                   payload || ${JSON.stringify({ channelId, ...later.set })}::jsonb, trace_id, source, occurred_at,
                   ${later.dead ? "dead" : "pending"}::text, ${attemptsAfter(row, later)}::int, ${later.reason ?? null}::text,
                   ${new Date(later.at).toISOString()}::timestamptz
            from ${outbox} where id = ${row.id}
            on conflict (id) do nothing`),
    );

/** The channels of an event that have a row of their own already, from a try that was cut off. */
export const handedOver = (db: any, id: string, channelIds: readonly string[]) =>
    q(async () => {
        const ids = channelIds.map((channelId) => `${id}:${channelId}`);
        const rows: { id: string }[] = await db
            .select({ id: outbox.id })
            .from(outbox)
            .where(inArray(outbox.id, ids));
        return new Set(rows.map((row) => row.id.slice(id.length + 1)));
    });

/** An older alert about the same monitor that this channel has not got yet. */
const older = (
    channelId: string,
    monitorId: unknown,
    at: unknown,
    /** Which of those that are not done. */
    which: SQL,
    except: string,
    /** What follows the key in the log. Apprise logs each URL, and one that got the alert is enough. */
    parts: readonly string[] = [""],
) => sql`
    exists (
        select 1 from brick_outbox o
        where o.listener = 'notify' and o.status in ('pending', 'claimed') and ${which} and o.id <> ${except}::text
          and o.payload->>'monitorId' = ${monitorId} and (o.payload->>'at')::numeric < ${at}
          and coalesce(o.payload->>'channelId', ${channelId}::text) = ${channelId}::text
          and (select jsonb_exists(m.channel_ids, ${channelId}::text) from monitors m where m.id = ${monitorId})
          and (o.name <> 'uptime.monitorUp' or (select ch.send_on_recovery from channels ch where ch.id = ${channelId}::text))
          and not exists (
              select 1 from notification_log l
              where l.id in (${sql.join(
                  parts.flatMap((part) => [
                      sql`o.id || ${part}::text`,
                      sql`o.id || ':' || ${channelId}::text || ${part}::text`,
                  ]),
                  sql`, `,
              )})
          )
          and (o.payload ? 'channelId' or not exists (select 1 from brick_outbox c where c.id = o.id || ':' || ${channelId}::text))
    )`;

/** Whether an older alert about the monitor still waits: a service that hears "up" first would open the alert after it. */
export const mustWait = (
    db: any,
    channelId: string,
    { id, payload: p }: Pick<WaitingAlert, "id" | "payload">,
    parts: readonly string[],
) =>
    q(async () => {
        const waits = older(
            channelId,
            sql`${p.monitorId}::text`,
            sql`${p.at}::numeric`,
            sql`true`,
            id,
            parts,
        );
        const [row] = await db.select({ waits }).from(sql`(select 1) one`);
        return row.waits === true;
    });

/** The same for a location: whether an older notice about it still waits. */
export const olderNoticeWaits = (db: any, id: string, locationId: string, at: number) =>
    q(async () => {
        const rows: unknown[] = await db
            .select({ id: outbox.id })
            .from(outbox)
            .where(
                and(
                    eq(outbox.listener, "notify-location"),
                    inArray(outbox.status, ["pending", "claimed"]),
                    ne(outbox.id, id),
                    sql`${outbox.payload}->>'locationId' = ${locationId}`,
                    sql`(${outbox.payload}->>'at')::numeric < ${at}::numeric`,
                ),
            )
            .limit(1);
        return rows.length > 0;
    });

const waitsAt = (channelId: string) =>
    and(
        eq(outbox.listener, "notify"),
        eq(outbox.status, "pending"),
        sql`${outbox.payload}->>'channelId' = ${channelId}`,
    )!;
const notBefore = sql`coalesce((${outbox.payload}->>'notBefore')::numeric, 0)`;
const waitsFor = (channelId: string, now: number) =>
    and(waitsAt(channelId), sql`${notBefore} <= ${now}::numeric`)!;
/** Of each monitor, the oldest alert that waits for the channel: the others come after it. */
const oldest = (channelId: string) => sql`
    select distinct on (${outbox.payload}->>'monitorId') ${outbox.id}, ${outbox.attempts}, ${outbox.seq}, ${notBefore} as not_before
    from ${outbox} where ${waitsAt(channelId)}
    order by ${outbox.payload}->>'monitorId', (${outbox.payload}->>'at')::numeric, ${outbox.seq}`;

/**
 * Wakes one of the alerts that wait for a channel, and says when it comes: at `at`, or later if none may come then. An
 * alert that was tried comes after the others, and else chance decides, so that one which the service never takes cannot
 * hold up the rest.
 */
export const wakeOne = (db: any, channelId: string, at: number) =>
    q(async (): Promise<number | "taken" | "nobody"> => {
        const [row] = await db.execute(sql`
            with pick as (
                select id, greatest(not_before, ${at}::numeric) as comes from (${oldest(channelId)}) first
                order by comes, attempts, random() limit 1
            ), woken as (
                update ${outbox} set available_at = to_timestamp(pick.comes / 1000) from pick
                where ${outbox.id} = pick.id and ${outbox.status} = 'pending'
                returning pick.comes
            )
            select (select count(*)::int from pick) as found, (select comes::float8 from woken) as comes`);
        return row.comes !== null ? row.comes : row.found > 0 ? "taken" : "nobody";
    });

/** Keeps the alerts asleep that would come before the channel may be asked again. */
export const holdBack = (db: any, channelId: string, until: number) =>
    q(() =>
        db
            .update(outbox)
            .set({
                availableAt: sql`${new Date(until + 2 * 60_000).toISOString()}::timestamptz + random() * interval '1 minute'`,
            })
            .where(
                and(waitsFor(channelId, until), lt(outbox.availableAt, new Date(until + 30_000))),
            ),
    );

/** Gives up the alerts from `before` that wait for a channel. */
export const giveUp = (db: any, channelId: string, before: number, reason: string) =>
    q((): Promise<Pick<WaitingAlert, "id" | "payload">[]> =>
        db
            .update(outbox)
            .set({ status: "dead", lastError: reason })
            .where(
                and(
                    waitsFor(channelId, Number.MAX_SAFE_INTEGER),
                    sql`(${outbox.payload}->>'at')::numeric <= ${before}::numeric`,
                ),
            )
            .returning({ id: outbox.id, payload: outbox.payload }),
    );

/**
 * Takes alerts that wait for a channel. It claims them as Brick does, so no other server sends them, and Brick hands
 * them out again if this server dies.
 */
export const takeWaiting = (
    db: any,
    channelId: string,
    claimedAt: Date,
    /** Now, for what may not come before its time. */
    now: number,
    options:
        | {
              /** The one that will speak for them all in one message. */
              speaker: string;
              least: number;
          }
        /** Each goes by itself, so none may have an older one about its monitor. */
        | { most: number },
) =>
    q(async (): Promise<WaitingAlert[]> =>
        db.transaction(async (tx: any) => {
            type Row = { id: string; monitorId: string; at: number };
            const fields = {
                id: outbox.id,
                monitorId: sql`${outbox.payload}->>'monitorId'`,
                at: sql`(${outbox.payload}->>'at')::float8`,
            };
            const speaks = "speaker" in options;
            const self = speaks ? options.speaker : "";
            // One message can hold both, unless the older one is not in it.
            const which = speaks
                ? sql`(o.status = 'claimed' or not o.payload ? 'channelId' or o.payload ? 'alone' or coalesce((o.payload->>'notBefore')::numeric, 0) > ${now}::numeric)`
                : sql`true`;
            const waits = waitsFor(channelId, now);
            const waiting = and(
                waits,
                speaks
                    ? sql`not ${outbox.payload} ? 'alone'`
                    : // To look for an older one is slow for thousands, so only the next few are looked at.
                      sql`${outbox.id} = any(array(
                          select id from (${oldest(channelId)}) first where not_before <= ${now}::numeric
                          order by attempts, seq limit ${options.most * 3}::int
                      ))`,
                sql`not ${older(channelId, sql`${outbox.payload}->>'monitorId'`, sql`(${outbox.payload}->>'at')::numeric`, which, self)}`,
            );
            const locked: Row[] = await tx
                .select(fields)
                .from(outbox)
                .where(waiting)
                .orderBy(outbox.attempts, outbox.seq)
                .limit(speaks ? MOST_AT_ONCE : options.most)
                .for("update", { skipLocked: true });
            // Brick is taking these right now, so what is newer about the same monitor has to come after them.
            const seen: Row[] = speaks
                ? await tx.select(fields).from(outbox).where(waiting)
                : locked;
            const ids = new Set(locked.map((row) => row.id));
            const taken = new Map<string, number>();
            for (const { id, monitorId, at } of seen)
                if (!ids.has(id) && id !== self)
                    taken.set(monitorId, Math.min(at, taken.get(monitorId) ?? Infinity));
            // One that is not seen any more has an older one that Brick took between the two queries.
            const still = new Set(seen.map((row) => row.id));
            const rows = locked.filter(
                (row) => still.has(row.id) && row.at < (taken.get(row.monitorId) ?? Infinity),
            );
            if (rows.length < (speaks ? options.least : 1)) return [];
            return tx
                .update(outbox)
                .set({
                    status: "claimed",
                    claimedAt,
                    attempts: sql`${outbox.attempts} + 1`,
                })
                .where(
                    inArray(
                        outbox.id,
                        rows.map((row) => row.id),
                    ),
                )
                .returning({
                    id: outbox.id,
                    name: outbox.name,
                    payload: outbox.payload,
                    attempts: outbox.attempts,
                });
        }),
    );

/** Which of `rows` the channel has got, though they came back: the database failed right after the message. */
export const loggedOf = (db: any, channelId: string, rows: readonly WaitingAlert[]) =>
    q(async () => {
        const found: { id: string }[] = await db
            .select({ id: notificationLog.id })
            .from(notificationLog)
            .where(
                inArray(
                    notificationLog.id,
                    rows.map((row) => alertKey(row.id, channelId)),
                ),
            );
        return new Set(found.map((row) => row.id));
    });

/** Logs the alerts of one message as sent, each for its monitor. */
export const logAll = (db: any, channelId: string, told: readonly WaitingAlert[]) =>
    q(() =>
        db
            .insert(notificationLog)
            .values(
                told.map((row) => ({
                    id: alertKey(row.id, channelId),
                    channelId,
                    monitorId: row.payload.monitorId,
                    event: row.name,
                })),
            )
            .onConflictDoNothing(),
    );

/** Ends the claim of `takeWaiting` on some of its rows, unless another server took them over meanwhile. */
export const release = (
    db: any,
    rows: readonly Pick<WaitingAlert, "id">[],
    claimedAt: Date,
    outcome: "delivered" | Later,
) => {
    if (rows.length === 0) return Effect.void;
    const set =
        outcome === "delivered"
            ? { status: "delivered", deliveredAt: new Date(), lastError: null }
            : {
                  status: outcome.dead ? "dead" : "pending",
                  availableAt: new Date(outcome.at),
                  ...(outcome.reason === undefined ? {} : { lastError: outcome.reason }),
                  ...(outcome.counts ? {} : { attempts: sql`${outbox.attempts} - 1` }),
                  payload: sql`${outbox.payload} || ${JSON.stringify(outcome.set ?? {})}::jsonb`,
              };
    return q(() =>
        db
            .update(outbox)
            .set({ ...set, claimedAt: null })
            .where(
                and(
                    inArray(
                        outbox.id,
                        rows.map((row) => row.id),
                    ),
                    eq(outbox.status, "claimed"),
                    eq(outbox.claimedAt, claimedAt),
                ),
            ),
    );
};

/** As long as Brick waits after a try that failed. */
export const backoff = (attempt: number) => 1000 * 2 ** (attempt - 1);
