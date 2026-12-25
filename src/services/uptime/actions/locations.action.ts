import { eq } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { LastFailure } from "../../../last-failure";
import { locationsOf } from "../../../rounds";
import { Actor } from "../actor";
import { Db } from "../context";
import { monitors } from "../resources/monitor/monitors.table";
import { uptime } from "../uptime.service";

export const locations = uptime.action({
    name: "locations",
    description:
        "Where the team's monitors can be checked from: the server itself and each added location, with whether it is calling. No tokens.",
    method: "GET",
    input: Schema.Struct({}),
    output: Schema.Struct({
        items: Schema.Array(
            Schema.Struct({
                id: Schema.String,
                name: Schema.String,
                builtin: Schema.Boolean,
                status: Schema.Literals(["online", "offline", "waiting", "upgrade"]),
                lastSeenAt: Schema.NullOr(Schema.Number),
                channelId: Schema.NullOr(Schema.String),
                lastFailure: Schema.NullOr(LastFailure),
                monitors: Schema.Number,
            }),
        ),
    }),
    execute: function* () {
        const db = yield* Db;
        const org = (yield* Actor).org.id;
        return yield* Effect.promise(async () => {
            const chosen = (await db
                .select({ ids: monitors.locationIds })
                .from(monitors)
                .where(eq(monitors.orgId, org))) as { ids: string[] }[];
            return {
                items: (await locationsOf(db, org, Date.now())).map((l) => ({
                    ...l,
                    monitors: chosen.filter((m) =>
                        m.ids.length === 0 ? l.builtin : m.ids.includes(l.id),
                    ).length,
                })),
            };
        });
    },
});
