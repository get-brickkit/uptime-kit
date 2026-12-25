import * as Brick from "@brickkit/core";
import { and, eq, isNotNull } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { setOwnerMailFailure } from "../../../last-failure";
import { Mailer, testNotice } from "../../../notify";
import { Db, Smtp } from "../context";
import { locationAdmin, ownersOf } from "../helpers";
import { channels } from "../resources/channel/channels.table";
import { locations } from "../tables/locations.table";
import { uptime } from "../uptime.service";

export const testLocationMail = uptime.action({
    name: "testLocationMail",
    description:
        "Send a test mail to the team's owners, who are told when a location without a channel goes offline",
    input: Schema.Struct({ id: Schema.String.check(Schema.isMaxLength(100)) }),
    output: Schema.Struct({
        ok: Schema.Boolean,
        error: Schema.NullOr(Schema.String),
        partly: Schema.Boolean,
    }),
    rateLimit: { per: "actor", max: 5, windowMs: 60_000 },
    execute: function* ({ input }) {
        const org = yield* locationAdmin;
        const db = yield* Db;
        const [location] = yield* Effect.promise((): Promise<(typeof locations.$inferSelect)[]> =>
            db
                .select()
                .from(locations)
                .where(
                    and(
                        eq(locations.id, input.id),
                        eq(locations.orgId, org),
                        isNotNull(locations.tokenHash),
                    ),
                ),
        );
        if (!location) return yield* new Brick.NotFound({ message: "No such location" });
        // One that was deleted since does not count: the owners are told then.
        const told = yield* Effect.promise((): Promise<unknown[]> =>
            db
                .select({ id: channels.id })
                .from(channels)
                .where(and(eq(channels.id, location.channelId ?? ""), eq(channels.orgId, org))),
        );
        if (told.length > 0)
            return yield* new Brick.BadRequest({
                message: "This location tells a channel. Send the test from there.",
            });
        const smtp = yield* Smtp;
        if (!(yield* Effect.promise(() => smtp.configured())))
            return { ok: false, error: "no mail server is set up" as string | null, partly: false };
        const { title, text } = testNotice(Date.now());
        const mailer = yield* Mailer;
        const owners = yield* Effect.promise(() => ownersOf(db, org));
        // At once: the browser does not wait for one slow mail server after another.
        const failed = yield* Effect.forEach(
            owners,
            (owner) =>
                mailer.send({ to: owner.email, subject: title, text }).pipe(
                    Effect.as(null),
                    Effect.catchTag("NotifyFailed", (e) => Effect.succeed(e.reason)),
                ),
            { concurrency: "unbounded" },
        );
        const reasons = [...new Set(failed.filter((reason) => reason !== null))];
        if (reasons.length > 0)
            return {
                ok: false,
                error: reasons.join("; ") as string | null,
                partly: failed.includes(null),
            };
        yield* setOwnerMailFailure(db, location, null);
        return { ok: true, error: null as string | null, partly: false };
    },
});
