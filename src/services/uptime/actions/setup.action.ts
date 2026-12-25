import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import {
    createOwner,
    hasUser,
    isEmail,
    isPassword,
    linkDigest,
    linkOpens,
} from "../../../bootstrap";
import { Auth, Db, Settings } from "../context";
import { uptime } from "../uptime.service";

// Far above what each field takes, so that `execute` says what is wrong in plain words, not the schema.
const text = Schema.String.check(Schema.isMaxLength(10_000));

export const setup = uptime.action({
    name: "setup",
    description:
        "Create the first account and its team. Needs the token of the setup link from the server's log, and works once.",
    public: true,
    input: Schema.Struct({
        token: Brick.Sensitive(Schema.String.check(Schema.isMaxLength(100))),
        email: text,
        password: Brick.Sensitive(text),
        name: Schema.optional(text),
        team: Schema.optional(text),
    }),
    output: Schema.Struct({ email: Schema.String }),
    rateLimit: { per: "ip", max: 10, windowMs: 60_000 },
    execute: function* ({ input }) {
        const { edition, sso } = yield* Settings;
        if (edition !== "self-hosted") return yield* new Brick.NotFound({ message: "Not found" });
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
        if (!sso.passwordSignIn)
            return yield* new Brick.Forbidden({
                message: "Password sign-in is off. Create the account with your sign-in provider.",
            });
        const email = input.email.trim().toLowerCase();
        if (email.length > 254 || !isEmail(email))
            return yield* new Brick.BadRequest({ message: "Enter a valid email address" });
        if (!isPassword(input.password))
            return yield* new Brick.BadRequest({
                message: "Use a password of 8 to 128 characters",
            });
        const name = input.name?.trim() ?? "";
        const team = input.team?.trim() ?? "";
        for (const [field, value] of [
            ["name", name],
            ["team name", team],
        ] as const) {
            if (value.length > 100)
                return yield* new Brick.BadRequest({
                    message: `Use a ${field} of 100 characters or less`,
                });
            // Postgres stores no null character in text: without this the insert answers 500.
            if (value.includes("\0"))
                return yield* new Brick.BadRequest({
                    message: `The ${field} has a character that cannot be saved`,
                });
        }
        const made = yield* Effect.promise(() =>
            createOwner(
                auth,
                db,
                {
                    email,
                    password: input.password,
                    name: name || email.split("@")[0]!,
                    team: team || "My team",
                },
                linkDigest(input.token),
            ),
        );
        if (made === "exists") return yield* done();
        if (made === "bad-link") return yield* badLink();
        return { email };
    },
});
