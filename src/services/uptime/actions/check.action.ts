import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { and, eq } from "drizzle-orm";
import { monitors } from "../resources/monitor/monitors.table";
import { Actor } from "../actor";
import { Checks, Db } from "../context";
import { uptime } from "../uptime.service";
import { MONITOR_KINDS, type MonitorKind } from "../../../../web/shared/monitor-types";

const NOT_ON_DEMAND: Record<MonitorKind["source"], string | null> = {
    probe: null,
    page: null,
    heartbeat: "A push monitor is checked when it is pushed to",
    alerts: "An Alertmanager monitor changes when Alertmanager calls it",
};

export const check = uptime.action({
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
    execute: function* ({ input }) {
        const db = yield* Db;
        const checking = yield* Checks;
        const org = (yield* Actor).org.id;
        const [found] = yield* Effect.promise((): Promise<(typeof monitors.$inferSelect)[]> =>
            db
                .select()
                .from(monitors)
                .where(and(eq(monitors.id, input.id), eq(monitors.orgId, org))),
        );
        if (!found) return yield* new Brick.NotFound({ message: "No such monitor" });
        const refusal = NOT_ON_DEMAND[MONITOR_KINDS[found.type].source];
        if (refusal) return yield* new Brick.BadRequest({ message: refusal });
        const outcome = yield* checking.checkMonitor(found).pipe(Effect.orDie);
        return {
            ok: outcome.ok,
            status: outcome.status,
            latencyMs: outcome.latencyMs,
            error: outcome.error,
        };
    },
});
