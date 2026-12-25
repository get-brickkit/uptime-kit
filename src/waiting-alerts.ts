import { and, eq, inArray, ne, sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import { q } from "./services/uptime/shared";
import { notificationLog } from "./services/uptime/tables/notification-log.table";
import { outbox } from "./services/uptime/tables/outbox.table";

/**
 * Alerts that wait stay in Brick's outbox. Waiting there takes none of its slots, so a slow channel holds up nobody. An
 * event is one row for all channels of its monitor. A channel that has to wait or that failed gets a row of its own,
 * with its own tries, or takes over the row when it is the only one.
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
}
export interface WaitingAlert {
    id: string;
    name: string;
    payload: AlertPayload;
    attempts: number;
    availableAt?: Date;
}
/** Postgres takes 65,535 values in one statement. */
const MOST_AT_ONCE = 5000;
/** Older than this, an alert that is still refused is given up. */
export const GIVE_UP_MS = 60 * 60_000;

/** What an alert to a channel is logged under. A row of its own has it as its id. */
export const alertKey = (id: string, channelId: string) =>
    id.endsWith(`:${channelId}`) ? id : `${id}:${channelId}`;

const mine = (row: Pick<WaitingAlert, "id" | "attempts">) =>
    // The number of tries too: after a slow minute, the row can be in the hands of another server.
    and(eq(outbox.id, row.id), eq(outbox.status, "claimed"), eq(outbox.attempts, row.attempts));

/** Puts an alert back until `at`. Brick counts a try when it hands an event out, and here none was made. */
export const putBack = (
    db: any,
    row: Pick<WaitingAlert, "id" | "attempts">,
    at: number,
    channelId?: string,
) =>
    q(() =>
        db
            .update(outbox)
            .set({
                status: "pending",
                claimedAt: null,
                attempts: row.attempts - 1,
                availableAt: new Date(at),
                ...(channelId === undefined
                    ? {}
                    : {
                          payload: sql`${outbox.payload} || jsonb_build_object('channelId', ${channelId}::text)`,
                      }),
            })
            .where(mine(row)),
    );

/** Gives one channel of an event a row of its own. `failed`: this try is used up. */
export const handOver = (
    db: any,
    row: Pick<WaitingAlert, "id" | "attempts">,
    channelId: string,
    at: number,
    failed?: { reason: string; dead: boolean },
) => {
    const attempts = failed ? row.attempts : row.attempts - 1;
    const status = failed?.dead ? "dead" : "pending";
    return q(() =>
        db.execute(sql`
            insert into ${outbox} (id, event_id, listener, name, payload, trace_id, source, occurred_at, status, attempts, last_error, available_at)
            select ${alertKey(row.id, channelId)}::text, event_id, listener, name,
                   payload || jsonb_build_object('channelId', ${channelId}::text), trace_id, source, occurred_at,
                   ${status}::text, ${attempts}::int, ${failed?.reason ?? null}::text, ${new Date(at).toISOString()}::timestamptz
            from ${outbox} where id = ${row.id}
            on conflict (id) do nothing`),
    );
};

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
          and exists (select 1 from monitors m where m.id = o.payload->>'monitorId' and jsonb_exists(m.channel_ids, ${channelId}::text))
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

/**
 * Takes the alerts that wait for a channel, when there are at least `least`. It claims them as Brick does, so no other
 * server sends them, and Brick hands them out again if this server dies.
 */
export const takeWaiting = (
    db: any,
    channelId: string,
    /** The one that will speak for them. */
    self: string,
    least: number,
    claimedAt: Date,
) =>
    q(async (): Promise<WaitingAlert[]> =>
        db.transaction(async (tx: any) => {
            type Row = { id: string; monitorId: string; at: number };
            const fields = {
                id: outbox.id,
                monitorId: sql`${outbox.payload}->>'monitorId'`,
                at: sql`(${outbox.payload}->>'at')::float8`,
            };
            const waiting = and(
                eq(outbox.listener, "notify"),
                eq(outbox.status, "pending"),
                sql`${outbox.payload}->>'channelId' = ${channelId}`,
                sql`not ${older(channelId, sql`${outbox.payload}->>'monitorId'`, sql`(${outbox.payload}->>'at')::numeric`, sql`(o.status = 'claimed' or not o.payload ? 'channelId')`, self)}`,
            );
            const locked: Row[] = await tx
                .select(fields)
                .from(outbox)
                .where(waiting)
                .limit(MOST_AT_ONCE)
                .for("update", { skipLocked: true });
            // Brick is taking these right now, so what is newer about the same monitor has to come after them.
            const seen: Row[] = await tx.select(fields).from(outbox).where(waiting);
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
            if (rows.length < least) return [];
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
                    availableAt: outbox.availableAt,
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
    rows: readonly WaitingAlert[],
    claimedAt: Date,
    outcome:
        | { status: "delivered" }
        | { status: "dead"; reason: string }
        /** `counts`: the try is used up, and the wait doubles with each. */
        | { status: "pending"; at: number; reason: string; counts: boolean }
        /** Its next try was not due yet, so this one did not count and that one stays. */
        | { status: "pending"; at: null },
) => {
    if (rows.length === 0) return Effect.void;
    const set =
        outcome.status === "delivered"
            ? { deliveredAt: new Date(), lastError: null }
            : outcome.status === "dead"
              ? { lastError: outcome.reason }
              : outcome.at === null
                ? { attempts: sql`${outbox.attempts} - 1` }
                : outcome.counts
                  ? {
                        lastError: outcome.reason,
                        availableAt: sql`${new Date(outcome.at).toISOString()}::timestamptz + interval '1 second' * power(2, ${outbox.attempts} - 1)`,
                    }
                  : {
                        lastError: outcome.reason,
                        availableAt: new Date(outcome.at),
                        attempts: sql`${outbox.attempts} - 1`,
                    };
    return q(() =>
        db
            .update(outbox)
            .set({ status: outcome.status, claimedAt: null, ...set })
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
