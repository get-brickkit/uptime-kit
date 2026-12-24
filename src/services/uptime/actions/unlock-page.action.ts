import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { unlockToken } from "../../../pages";
import { SLUG } from "../shared";
import { Settings } from "../context";
import { lockRow } from "../helpers";
import { uptime } from "../uptime.service";

export const unlockPage = uptime.action({
    name: "unlockPage",
    description:
        "Trade a status page's password for a token that opens it for 12 hours. Wrong tries are limited.",
    public: true,
    input: Schema.Struct({
        slug: Schema.String.check(Schema.isPattern(new RegExp(SLUG))),
        password: Schema.String.check(Schema.isMaxLength(200)),
    }),
    output: Schema.Struct({ token: Schema.String }),
    rateLimit: [
        { per: "ip", max: 10, windowMs: 60_000 },
        { per: ({ input }) => `page:${input.slug}`, max: 30, windowMs: 60_000 },
    ],
    execute: function* ({ input }) {
        const { secret } = yield* Settings;
        const page = yield* lockRow(input.slug);
        if (!page?.passwordHash)
            return yield* new Brick.NotFound({ message: "No such status page" });
        const right = yield* Effect.promise(() =>
            Bun.password.verify(input.password, page.passwordHash!),
        );
        if (!right) return yield* new Brick.Forbidden({ message: "That password is not right" });
        return {
            token: unlockToken(secret, { id: page.id, passwordHash: page.passwordHash }),
        };
    },
});
