import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { and, eq } from "drizzle-orm";
import { Notifier, testNotice } from "../../../notify";
import { channels } from "../resources/channel/channels.table";
import { Actor } from "../actor";
import type { Kit } from "../kit";

export const addTestChannel = ({ service, db, run }: Kit) =>
    service.action({
        name: "testChannel",
        description: "Send a test notification through a channel",
        input: Schema.Struct({ id: Schema.String }),
        output: Schema.Struct({ ok: Schema.Boolean, error: Schema.NullOr(Schema.String) }),
        rateLimit: { per: "actor", max: 5, windowMs: 60_000 },
        execute: ({ input }) =>
            run(
                Effect.gen(function* () {
                    const org = (yield* Actor).org.id;
                    const [channel] = yield* Effect.promise(
                        (): Promise<(typeof channels.$inferSelect)[]> =>
                            db
                                .select()
                                .from(channels)
                                .where(and(eq(channels.id, input.id), eq(channels.orgId, org))),
                    );
                    if (!channel) return yield* new Brick.NotFound({ message: "No such channel" });
                    const notifier = yield* Notifier;
                    return yield* notifier.send(channel, testNotice(Date.now())).pipe(
                        Effect.as({ ok: true, error: null as string | null }),
                        Effect.catchTag("NotifyFailed", (e) =>
                            Effect.succeed({ ok: false, error: e.reason as string | null }),
                        ),
                    );
                }),
            ),
    });
