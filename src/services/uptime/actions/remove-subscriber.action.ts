import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { and, eq } from "drizzle-orm";
import { statusSubscribers as s } from "../tables/status-subscribers.table";
import { Actor } from "../actor";
import { Db } from "../context";
import { isAdmin } from "../helpers";
import { uptime } from "../uptime.service";

export const removeSubscriber = uptime.action({
    name: "removeSubscriber",
    description: "Delete one subscriber of a status page. Owners and admins only.",
    input: Schema.Struct({ id: Schema.String.check(Schema.isMaxLength(100)) }),
    output: Schema.Struct({ success: Schema.Boolean }),
    execute: function* ({ input }) {
        const db = yield* Db;
        const { org } = yield* Actor;
        if (!isAdmin(org.role))
            return yield* new Brick.Forbidden({
                message: "Only an owner or admin can remove a subscriber",
            });
        const gone = (yield* Effect.promise(() =>
            db
                .delete(s)
                .where(and(eq(s.id, input.id), eq(s.orgId, org.id)))
                .returning({ id: s.id }),
        )) as unknown[];
        if (gone.length === 0) return yield* new Brick.NotFound({ message: "No such subscriber" });
        return { success: true };
    },
});
