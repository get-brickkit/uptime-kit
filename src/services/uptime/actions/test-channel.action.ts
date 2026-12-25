import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { and, eq } from "drizzle-orm";
import { setLastFailure } from "../../../last-failure";
import { Notifier, testNotice } from "../../../notify";
import { channels } from "../resources/channel/channels.table";
import { Actor } from "../actor";
import { Db } from "../context";
import { uptime } from "../uptime.service";

export const testChannel = uptime.action({
    name: "testChannel",
    description: "Send a test notification through a channel",
    input: Schema.Struct({ id: Schema.String }),
    output: Schema.Struct({ ok: Schema.Boolean, error: Schema.NullOr(Schema.String) }),
    rateLimit: { per: "actor", max: 5, windowMs: 60_000 },
    execute: function* ({ input }) {
        const db = yield* Db;
        const org = (yield* Actor).org.id;
        const [channel] = yield* Effect.promise((): Promise<(typeof channels.$inferSelect)[]> =>
            db
                .select()
                .from(channels)
                .where(and(eq(channels.id, input.id), eq(channels.orgId, org))),
        );
        if (!channel) return yield* new Brick.NotFound({ message: "No such channel" });
        const notifier = yield* Notifier;
        return yield* notifier.send(channel, testNotice(Date.now())).pipe(
            Effect.tap(() => Effect.orDie(setLastFailure(db, channel, null))),
            Effect.as({ ok: true, error: null as string | null }),
            Effect.catchTag("NotifyFailed", (e) =>
                Effect.succeed({ ok: false, error: e.reason as string | null }),
            ),
        );
    },
});
