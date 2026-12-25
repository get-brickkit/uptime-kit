import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { linkOpens } from "../../../bootstrap";
import { Db, Settings } from "../context";
import { uptime } from "../uptime.service";

export const checkSetupLink = uptime.action({
    name: "checkSetupLink",
    description: "Whether a setup link still works. Only on a self-hosted server with no account.",
    public: true,
    // A body, not a query string: proxies log query strings.
    input: Schema.Struct({
        token: Brick.Sensitive(Schema.String.check(Schema.isMaxLength(100))),
    }),
    output: Schema.Struct({ valid: Schema.Boolean }),
    rateLimit: { per: "ip", max: 20, windowMs: 60_000 },
    execute: function* ({ input }) {
        if ((yield* Settings).edition !== "self-hosted")
            return yield* new Brick.NotFound({ message: "Not found" });
        const db = yield* Db;
        return { valid: yield* Effect.promise(() => linkOpens(db, input.token)) };
    },
});
