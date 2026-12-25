import * as Brick from "@brickkit/core";
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { Db, Network } from "../context";
import { locationAdmin } from "../helpers";
import { monitorProblem } from "../resources/monitor/monitor.resource";
import { monitors } from "../resources/monitor/monitors.table";
import { locationChecks } from "../tables/location-checks.table";
import { locations } from "../tables/locations.table";
import { uptime } from "../uptime.service";

export const removeLocation = uptime.action({
    name: "removeLocation",
    description:
        "Remove a location. Its token stops working at once, and a monitor checked only from it is checked from the server again, or paused when the server may not reach its private address.",
    input: Schema.Struct({ id: Schema.String.check(Schema.isMaxLength(100)) }),
    output: Schema.Struct({ ok: Schema.Boolean }),
    rateLimit: { per: "actor", max: 30, windowMs: 60_000 },
    execute: function* ({ input }) {
        const org = yield* locationAdmin;
        const db = yield* Db;
        const { net } = yield* Network;
        const removed = yield* Effect.promise((): Promise<boolean> =>
            db.transaction(async (tx: any) => {
                const found = await tx
                    .delete(locations)
                    .where(
                        and(
                            eq(locations.id, input.id),
                            eq(locations.orgId, org),
                            isNotNull(locations.tokenHash),
                        ),
                    )
                    .returning({ id: locations.id });
                if (found.length === 0) return false;
                // A worker may check a private address that the server refuses. Left to the server, such a monitor
                // would report an outage that is none, so it is paused instead.
                const only: (typeof monitors.$inferSelect)[] = await tx
                    .select()
                    .from(monitors)
                    .where(
                        and(
                            eq(monitors.orgId, org),
                            sql`${monitors.locationIds} = jsonb_build_array(${input.id}::text)`,
                        ),
                    )
                    .for("update");
                // The rows are locked meanwhile, so a slow resolver gets three seconds, and then
                // counts like a name that does not resolve: it is no reason to pause a monitor.
                const problems = await Promise.all(
                    only.map((m) =>
                        Promise.race([monitorProblem(net, m), Bun.sleep(3000).then(() => null)]),
                    ),
                );
                const refused = only.filter((_, i) => problems[i] !== null).map((m) => m.id);
                // Their open rounds are dropped with the choice.
                const changed: { id: string }[] = await tx
                    .update(monitors)
                    .set({
                        locationIds: sql`${monitors.locationIds} - ${input.id}::text`,
                        roundAt: null,
                        roundDeadline: null,
                        undecidedAt: null,
                        undecidedMs: 0,
                    })
                    .where(
                        and(
                            eq(monitors.orgId, org),
                            sql`jsonb_exists(${monitors.locationIds}, ${input.id})`,
                        ),
                    )
                    .returning({ id: monitors.id });
                if (refused.length > 0)
                    await tx
                        .update(monitors)
                        .set({ paused: true })
                        .where(inArray(monitors.id, refused));
                if (changed.length > 0)
                    await tx.delete(locationChecks).where(
                        and(
                            inArray(
                                locationChecks.monitorId,
                                changed.map((m) => m.id),
                            ),
                            isNull(locationChecks.reportedAt),
                        ),
                    );
                await tx.delete(locationChecks).where(eq(locationChecks.locationId, input.id));
                return true;
            }),
        );
        if (!removed) return yield* new Brick.NotFound({ message: "No such location" });
        return { ok: true };
    },
});
