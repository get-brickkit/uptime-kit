import * as Brick from "@brickkit/core";
import { and, eq, isNotNull } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { SERVER_LOCATION } from "../../../../web/shared/locations";
import { serverRowId } from "../../../rounds";
import { Db } from "../context";
import { locationAdmin, ownChannel } from "../helpers";
import { locations } from "../tables/locations.table";
import { uptime } from "../uptime.service";

export const saveLocation = uptime.action({
    name: "saveLocation",
    description:
        "Rename a location, and choose the channel told when it goes offline (null: mail to the owners). The server's own location is `server`.",
    input: Schema.Struct({
        id: Schema.String.check(Schema.isMaxLength(100)),
        name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(60)),
        channelId: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(100)))),
    }),
    output: Schema.Struct({ ok: Schema.Boolean }),
    rateLimit: { per: "actor", max: 30, windowMs: 60_000 },
    execute: function* ({ input }) {
        const org = yield* locationAdmin;
        const db = yield* Db;
        const name = input.name.trim();
        if (name === "")
            return yield* new Brick.BadRequest({ message: "Give the location a name" });
        if (input.id === SERVER_LOCATION) {
            yield* Effect.promise(() =>
                db
                    .insert(locations)
                    .values({ id: serverRowId(org), orgId: org, name })
                    .onConflictDoUpdate({ target: locations.id, set: { name } }),
            );
            return { ok: true };
        }
        const channelId = yield* ownChannel(input.channelId, org);
        const found = yield* Effect.promise((): Promise<unknown[]> =>
            db
                .update(locations)
                .set({
                    name,
                    ...(input.channelId === undefined
                        ? {}
                        : // It was about the owners' mail, and a channel is told from now on.
                          { channelId, ...(channelId === null ? {} : { lastFailure: null }) }),
                })
                .where(
                    and(
                        eq(locations.id, input.id),
                        eq(locations.orgId, org),
                        isNotNull(locations.tokenHash),
                    ),
                )
                .returning({ id: locations.id }),
        );
        if (found.length === 0) return yield* new Brick.NotFound({ message: "No such location" });
        return { ok: true };
    },
});
