import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { and, eq } from "drizzle-orm";
import { monitors } from "../resources/monitor/monitors.table";
import { Actor } from "../actor";
import { Db } from "../context";
import { cache, uptime } from "../uptime.service";
import { MONITOR_KINDS, type MonitorType } from "../../../../web/shared/monitor-types";

const dropBadge = (token: string) => cache.delete(`badge:${token}`).pipe(Effect.ignore);

export const setMonitorBadges = uptime.action({
    name: "setMonitorBadges",
    description:
        "Turn the public badges of a monitor on or off. On gives the token in their addresses; `rotate` changes it, so old addresses stop working.",
    input: Schema.Struct({
        id: Schema.String,
        enabled: Schema.Boolean,
        rotate: Schema.optional(Schema.Boolean),
    }),
    output: Schema.Struct({ token: Schema.NullOr(Schema.String), timed: Schema.Boolean }),
    rateLimit: { per: "actor", max: 30, windowMs: 60_000 },
    execute: function* ({ input }) {
        const db = yield* Db;
        const org = (yield* Actor).org.id;
        type Found = { badgeToken: string | null; type: MonitorType };
        const [found] = yield* Effect.promise((): Promise<Found[]> =>
            db
                .select({ badgeToken: monitors.badgeToken, type: monitors.type })
                .from(monitors)
                .where(and(eq(monitors.id, input.id), eq(monitors.orgId, org))),
        );
        if (!found) return yield* new Brick.NotFound({ message: "No such monitor" });
        const token = !input.enabled
            ? null
            : input.rotate || !found.badgeToken
              ? Buffer.from(crypto.getRandomValues(new Uint8Array(18))).toString("base64url")
              : found.badgeToken;
        if (token !== found.badgeToken) {
            yield* Effect.promise(() =>
                db.update(monitors).set({ badgeToken: token }).where(eq(monitors.id, input.id)),
            );
            if (found.badgeToken) yield* dropBadge(found.badgeToken);
        }
        return { token, timed: MONITOR_KINDS[found.type].source !== "alerts" };
    },
});
