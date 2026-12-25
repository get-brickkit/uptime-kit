import { Effect, Schema } from "effect";
import { oneOf } from "../shared";
import { hasUser } from "../../../bootstrap";
import { providersOf } from "../../../sso";
import { Db, EDITIONS, Settings } from "../context";
import { pageForDomain } from "../helpers";
import { uptime } from "../uptime.service";

export const instance = uptime.action({
    // Behind a proxy that does not send x-forwarded-for, all visitors would share one counter.
    // oxlint-disable-next-line brick/public-rate-limit
    name: "instance",
    description:
        "Which edition this server is, how people sign in, whether anyone may sign up and whether it still has no account. Nothing secret.",
    method: "GET",
    public: true,
    input: Schema.Struct({
        host: Schema.optional(Schema.String.check(Schema.isMaxLength(253))),
    }),
    output: Schema.Struct({
        edition: oneOf(EDITIONS),
        signUpOpen: Schema.Boolean,
        appUrl: Schema.String,
        domainSlug: Schema.NullOr(Schema.String),
        setupNeeded: Schema.Boolean,
        passwordSignIn: Schema.Boolean,
        providers: Schema.Array(
            Schema.Struct({
                id: Schema.String,
                name: Schema.String,
                issuer: Schema.optional(Schema.String),
            }),
        ),
    }),
    execute: function* ({ input }) {
        const { edition, baseURL, appHost, sso } = yield* Settings;
        const host = input.host?.toLowerCase().replace(/:\d+$/, "") ?? "";
        const domainSlug = host === "" || host === appHost ? null : yield* pageForDomain(host);
        const db = yield* Db;
        const setupNeeded =
            edition === "self-hosted" && !(yield* Effect.promise(() => hasUser(db)));
        return {
            edition,
            signUpOpen: edition === "cloud",
            appUrl: baseURL,
            domainSlug,
            setupNeeded,
            passwordSignIn: sso.passwordSignIn,
            providers: providersOf(sso),
        };
    },
});
