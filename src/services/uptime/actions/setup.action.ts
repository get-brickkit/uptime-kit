import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { createOwner, hasUser, isEmail, isPassword, linkOpens } from "../../../bootstrap";
import { Auth, Db, Settings } from "../context";
import { uptime } from "../uptime.service";

const short = Schema.String.check(Schema.isMaxLength(100));

export const setup = uptime.action({
    name: "setup",
    description:
        "Create the first account and its team. Needs the token of the setup link from the server's log, and works once.",
    public: true,
    input: Schema.Struct({
        token: Brick.Sensitive(short),
        email: Schema.String.check(Schema.isMaxLength(254)),
        password: Brick.Sensitive(Schema.String.check(Schema.isMaxLength(200))),
        name: Schema.optional(short),
        team: Schema.optional(short),
    }),
    output: Schema.Struct({ email: Schema.String }),
    rateLimit: { per: "ip", max: 10, windowMs: 60_000 },
    execute: function* ({ input }) {
        if ((yield* Settings).edition !== "self-hosted")
            return yield* new Brick.NotFound({ message: "Not found" });
        const db = yield* Db;
        const auth = yield* Auth;
        const done = () =>
            new Brick.Conflict({ message: "This server already has an account. Sign in." });
        const badLink = () =>
            new Brick.Forbidden({
                message: "This setup link does not work. Use the newest one in your server's logs.",
            });
        // Looked at before the password is hashed, so a wrong token costs next to nothing. Decided again under the lock.
        if (yield* Effect.promise(() => hasUser(db))) return yield* done();
        if (!(yield* Effect.promise(() => linkOpens(db, input.token)))) return yield* badLink();
        const email = input.email.trim().toLowerCase();
        if (!isEmail(email))
            return yield* new Brick.BadRequest({ message: "Enter a valid email address" });
        if (!isPassword(input.password))
            return yield* new Brick.BadRequest({
                message: "Use a password of 8 to 128 characters",
            });
        const made = yield* Effect.promise(() =>
            createOwner(
                auth,
                db,
                {
                    email,
                    password: input.password,
                    name: input.name?.trim() || email.split("@")[0]!,
                    team: input.team?.trim() || "My team",
                },
                input.token,
            ),
        );
        if (made === "exists") return yield* done();
        if (made === "bad-link") return yield* badLink();
        return { email };
    },
});
