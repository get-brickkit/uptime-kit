import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { and, eq } from "drizzle-orm";
import { monitors } from "../resources/monitor/monitors.table";
import { Actor } from "../actor";
import type { Kit } from "../kit";

export const addCheck = ({ service, db, run, checking }: Kit) =>
    service.action({
        name: "check",
        description: "Probe a monitor now and record the result",
        input: Schema.Struct({ id: Schema.String }),
        output: Schema.Struct({
            ok: Schema.Boolean,
            status: Schema.NullOr(Schema.Number),
            latencyMs: Schema.Number,
            error: Schema.NullOr(Schema.String),
        }),
        rateLimit: { per: "actor", max: 30, windowMs: 60_000 },
        execute: ({ input }) =>
            run(
                Effect.gen(function* () {
                    const org = (yield* Actor).org.id;
                    const [found] = yield* Effect.promise(
                        (): Promise<(typeof monitors.$inferSelect)[]> =>
                            db
                                .select()
                                .from(monitors)
                                .where(and(eq(monitors.id, input.id), eq(monitors.orgId, org))),
                    );
                    if (!found) return yield* new Brick.NotFound({ message: "No such monitor" });
                    if (found.type === "push")
                        return yield* new Brick.BadRequest({
                            message: "A push monitor is checked when it is pushed to",
                        });
                    const outcome = yield* checking.checkMonitor(found).pipe(Effect.orDie);
                    return {
                        ok: outcome.ok,
                        status: outcome.status,
                        latencyMs: outcome.latencyMs,
                        error: outcome.error,
                    };
                }),
            ),
    });
