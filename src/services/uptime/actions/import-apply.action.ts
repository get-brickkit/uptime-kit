import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { Actor } from "../actor";
import { callAs } from "../call";
import { Importer } from "../context";
import { refusal } from "../shared";
import { uptime } from "../uptime.service";

const Named = (extra: Record<string, any>) =>
    Schema.Array(Schema.Struct({ name: Schema.String, ...extra }));

export const importApply = uptime.action({
    name: "importApply",
    description:
        "Create what a preview showed, as the monitors, channels, status pages and maintenance windows of the organization. Owners and admins only.",
    input: Schema.Struct({
        token: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
    }),
    output: Schema.Struct({
        created: Schema.Struct({
            monitors: Schema.Number,
            channels: Schema.Number,
            pages: Schema.Number,
            windows: Schema.Number,
        }),
        skipped: Named({ kind: Schema.String, reason: Schema.String }),
        errors: Named({ kind: Schema.String, error: Schema.String }),
        warnings: Schema.Array(Schema.String),
        pushUrls: Named({ url: Schema.String }),
        domains: Schema.Array(
            Schema.Struct({
                page: Schema.String,
                domain: Schema.String,
                record: Schema.String,
                value: Schema.String,
            }),
        ),
    }),
    rateLimit: { per: "actor", max: 3, windowMs: 60_000 },
    execute: function* ({ input }) {
        const importer = yield* Importer;
        const caller = yield* Actor;
        if (!caller.org.role.split(",").some((r) => r === "owner" || r === "admin"))
            return yield* new Brick.Forbidden({ message: "Only an owner or admin can import" });
        const call = yield* callAs("import", caller);
        const done = yield* Effect.promise(() =>
            refusal(() => importer.confirm({ call, orgId: caller.org.id }, input.token)),
        );
        if (!done.ok) return yield* new Brick.BadRequest({ message: done.message });
        return done.value;
    },
});
