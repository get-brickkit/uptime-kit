import * as Brick from "@brickkit/core";
import { and, count, eq, isNotNull } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { MAX_LOCATIONS } from "../../../../web/shared/locations";
import { workerCommand } from "../../../protocol";
import { hashToken, newToken } from "../../../tokens";
import { Db, Settings } from "../context";
import { locationAdmin, ownChannel } from "../helpers";
import { locations } from "../tables/locations.table";
import { organization } from "../tables/organization.table";
import { uptime } from "../uptime.service";

export const addLocation = uptime.action({
    name: "addLocation",
    description:
        "Add a location to check from. The answer holds its token and a docker run command, once: only a hash of the token is kept.",
    input: Schema.Struct({
        name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(60)),
        channelId: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(100)))),
    }),
    output: Schema.Struct({ id: Schema.String, token: Schema.String, command: Schema.String }),
    rateLimit: { per: "actor", max: 10, windowMs: 60_000 },
    execute: function* ({ input }) {
        const org = yield* locationAdmin;
        const db = yield* Db;
        const name = input.name.trim();
        if (name === "")
            return yield* new Brick.BadRequest({ message: "Give the location a name" });
        const channelId = yield* ownChannel(input.channelId, org);
        const token = newToken();
        const made = yield* Effect.promise((): Promise<{ id: string } | null> =>
            db.transaction(async (tx: any) => {
                // Locked, so that two at once cannot both take the last place.
                await tx
                    .select({ id: organization.id })
                    .from(organization)
                    .where(eq(organization.id, org))
                    .for("update");
                const [{ total }] = await tx
                    .select({ total: count() })
                    .from(locations)
                    .where(and(eq(locations.orgId, org), isNotNull(locations.tokenHash)));
                if (total >= MAX_LOCATIONS) return null;
                const [row] = await tx
                    .insert(locations)
                    .values({ orgId: org, name, channelId, tokenHash: hashToken(token) })
                    .returning({ id: locations.id });
                return row;
            }),
        );
        if (!made)
            return yield* new Brick.BadRequest({
                message: `A team has at most ${MAX_LOCATIONS} locations`,
            });
        const { baseURL } = yield* Settings;
        return { id: made.id, token, command: workerCommand(baseURL, token) };
    },
});
