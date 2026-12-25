import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { asc, eq } from "drizzle-orm";
import { statusSubscribers as s } from "../tables/status-subscribers.table";
import { Actor } from "../actor";
import { Db } from "../context";
import { isAdmin, ownPage } from "../helpers";
import { uptime } from "../uptime.service";

export const subscribers = uptime.action({
    name: "subscribers",
    description:
        "How many people get email updates from a status page. An owner or admin also gets their addresses.",
    method: "GET",
    input: Schema.Struct({ pageId: Schema.String.check(Schema.isMaxLength(100)) }),
    output: Schema.Struct({
        confirmed: Schema.Int,
        pending: Schema.Int,
        items: Schema.NullOr(
            Schema.Array(
                Schema.Struct({
                    id: Schema.String,
                    email: Schema.String,
                    createdAt: Schema.Number,
                    confirmedAt: Schema.NullOr(Schema.Number),
                }),
            ),
        ),
    }),
    execute: function* ({ input }) {
        const db = yield* Db;
        const { org } = yield* Actor;
        const page = yield* ownPage(input.pageId, org.id);
        if (!page) return yield* new Brick.NotFound({ message: "No such status page" });
        const rows = (yield* Effect.promise(() =>
            db
                .select({
                    id: s.id,
                    email: s.email,
                    createdAt: s.createdAt,
                    confirmedAt: s.confirmedAt,
                })
                .from(s)
                .where(eq(s.pageId, page.id))
                .orderBy(asc(s.createdAt), asc(s.email)),
        )) as { id: string; email: string; createdAt: number; confirmedAt: number | null }[];
        const confirmed = rows.filter((r) => r.confirmedAt !== null).length;
        return {
            confirmed,
            pending: rows.length - confirmed,
            items: isAdmin(org.role) ? rows : null,
        };
    },
});
