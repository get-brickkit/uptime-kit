import { and, eq, inArray, sql } from "drizzle-orm";
import { Clock, Effect, Exit, Schema } from "effect";
import { isDeepStrictEqual } from "node:util";
import { shorten } from "./logic";
import type { NotifyFailed } from "./notify";
import { q } from "./services/uptime/shared";
import { channels } from "./services/uptime/resources/channel/channels.table";
import { locations } from "./services/uptime/tables/locations.table";
import { notificationLog } from "./services/uptime/tables/notification-log.table";

const Named = Schema.Struct({ id: Schema.String, name: Schema.String });
export const LastFailure = Schema.Struct({
    at: Schema.Number,
    reason: Schema.String,
    /** What the alert was about: one of the two. */
    monitor: Schema.NullOr(Named),
    location: Schema.NullOr(Named),
    /** Others of the owners got the mail. */
    partly: Schema.optionalKey(Schema.Boolean),
});
export type LastFailure = typeof LastFailure.Type;

type Channel = typeof channels.$inferSelect;
/**
 * `url` counts from 1 in a channel that sends to several, and is 0 in any other. `refused` is a part that an earlier
 * try was refused for good, so this one left it out.
 */
export type Part = {
    url: number;
    result: "sent" | "skipped" | "refused" | NotifyFailed;
};

export const ALERT_ATTEMPTS = 8;
const MAX_REASON = 300;
export const UNFINISHED = "the last try did not finish";

/**
 * Null clears it. An outcome of settings that were changed while the notice was on its way says nothing about the new
 * ones. They are compared here and not in the query, whose text and values can end up in a log.
 *
 * It never fails: the notice itself is sent or not by now, and other channels may still be waiting for theirs.
 */
export const setLastFailure = (db: any, sentTo: Channel, failure: LastFailure | null) =>
    q(() =>
        db.transaction(async (tx: any) => {
            const own = and(eq(channels.id, sentTo.id), eq(channels.orgId, sentTo.orgId));
            const [now] = (await tx.select().from(channels).where(own).for("update")) as Channel[];
            if (!now || !isDeepStrictEqual(now.config, sentTo.config)) return;
            if (now.lastFailure === null && failure === null) return;
            await tx.update(channels).set({ lastFailure: failure }).where(own);
        }),
    ).pipe(
        Effect.catch(() =>
            Effect.logWarning(`Could not save how the notice to channel ${sentTo.id} went`),
        ),
    );

type SentFor = Pick<typeof locations.$inferSelect, "id" | "orgId" | "channelId">;
const sameChannel = (location: SentFor) =>
    and(
        eq(locations.id, location.id),
        eq(locations.orgId, location.orgId),
        sql`${locations.channelId} is not distinct from ${location.channelId}::text`,
    );
const unsaved = (location: SentFor) =>
    Effect.logWarning(`Could not save how the mail about location ${location.id} went`);

/** The same for the mail that the owners get about a location, unless another channel was chosen meanwhile. */
export const setOwnerMailFailure = (db: any, location: SentFor, failure: LastFailure | null) =>
    q(() => db.update(locations).set({ lastFailure: failure }).where(sameChannel(location))).pipe(
        Effect.catch(() => unsaved(location)),
    );

/** Adds to the refusal that is kept that another owner got the mail on a later try. */
export const setOwnerMailPartly = (db: any, location: SentFor) =>
    q(() =>
        db
            .update(locations)
            .set({ lastFailure: sql`${locations.lastFailure} || '{"partly":true}'::jsonb` })
            .where(sameChannel(location)),
    ).pipe(Effect.catch(() => unsaved(location)));

const reasonOf = (failed: readonly { url: number; result: NotifyFailed }[]) => {
    const reasons = [...failed]
        .sort((a, b) => a.url - b.url)
        .map(({ url, result }) => (url ? `URL ${url}: ${result.reason}` : result.reason));
    const text = [...new Set(reasons)].join("; ");
    return shorten(text, MAX_REASON);
};

/**
 * Runs one try of an alert to one channel, or to the owners. A failure is saved only when no try is left, the refusal is
 * final or the channel has failed for a while, so a hiccup that a retry repairs is never shown.
 */
export const keepLastFailure = <P extends Part, E, R>(
    db: any,
    /** Null: it got through. */
    save: (failure: LastFailure | null) => Effect.Effect<unknown>,
    attempt: number,
    /** What each part is logged under once it is sent. */
    keys: readonly string[],
    about: Pick<LastFailure, "monitor" | "location">,
    send: Effect.Effect<readonly P[], E, R>,
    /** What to add to the reason of a failure that is to be shown. Null: not yet. */
    shown: () => string | null = () => (attempt >= ALERT_ATTEMPTS ? "" : null),
) => {
    const last = attempt >= ALERT_ATTEMPTS;
    const fail = (reason: string) =>
        Effect.flatMap(Clock.currentTimeMillis, (at) => save({ at, reason, ...about }));
    // An earlier try may have told all of these, and only another channel was still to be told.
    const cutOff = q((): Promise<unknown[]> =>
        db
            .select({ id: notificationLog.id })
            .from(notificationLog)
            .where(inArray(notificationLog.id, [...keys])),
    ).pipe(
        Effect.flatMap((sent) => (sent.length < keys.length ? fail(UNFINISHED) : Effect.void)),
        Effect.ignore,
    );
    return send.pipe(
        Effect.tap((parts) => {
            const failed = parts.flatMap(({ url, result }) =>
                typeof result === "string" ? [] : [{ url, result }],
            );
            const final = shown();
            if (failed.length === 0)
                return parts.some((p) => p.result === "sent") &&
                    !parts.some((p) => p.result === "refused")
                    ? save(null)
                    : Effect.void;
            const lost = final === null ? failed.filter((p) => p.result.permanent) : failed;
            return lost.length > 0 ? fail(reasonOf(lost) + (final ?? "")) : Effect.void;
        }),
        // The dispatcher interrupts a try that takes too long, and gives the delivery up after the last one.
        Effect.onExit((exit) => (last && Exit.isFailure(exit) ? cutOff : Effect.void)),
    );
};
