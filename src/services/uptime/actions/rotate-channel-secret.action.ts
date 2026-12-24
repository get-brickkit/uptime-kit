import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { and, eq } from "drizzle-orm";
import { newSigningSecret } from "../../../notify";
import { channels } from "../resources/channel/channels.table";
import { Actor } from "../actor";
import type { Kit } from "../kit";

export const addRotateChannelSecret = ({ service, db }: Kit) =>
    service.action({
        name: "rotateChannelSecret",
        description:
            "Make a new signing secret for a webhook channel. Its requests carry a standard-webhooks signature made with it. The secret is in the answer once and never again.",
        input: Schema.Struct({ id: Schema.String }),
        output: Schema.Struct({ secret: Schema.String }),
        rateLimit: { per: "actor", max: 10, windowMs: 60_000 },
        execute: function* ({ input }) {
            const org = (yield* Actor).org.id;
            const [channel] = yield* Effect.promise((): Promise<(typeof channels.$inferSelect)[]> =>
                db
                    .select()
                    .from(channels)
                    .where(and(eq(channels.id, input.id), eq(channels.orgId, org))),
            );
            if (!channel) return yield* new Brick.NotFound({ message: "No such channel" });
            if (channel.kind !== "webhook")
                return yield* new Brick.BadRequest({
                    message: "Only a webhook channel signs its requests",
                });
            const secret = newSigningSecret();
            yield* Effect.promise(() =>
                db
                    .update(channels)
                    .set({ config: { ...channel.config, secret } })
                    .where(eq(channels.id, channel.id)),
            );
            return { secret };
        },
    });
