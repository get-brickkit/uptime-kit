import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { and, eq } from "drizzle-orm";
import { monitors } from "../resources/monitor/monitors.table";
import { Actor } from "../actor";
import type { Kit } from "../kit";

export const addSetMonitorBadges = ({ service, db, cache }: Kit) => {
    const dropBadge = (token: string) => cache.delete(`badge:${token}`).pipe(Effect.ignore);

    return service.action({
        name: "setMonitorBadges",
        description:
            "Turn the public badges of a monitor on or off. On gives the token in their addresses; `rotate` changes it, so old addresses stop working.",
        input: Schema.Struct({
            id: Schema.String,
            enabled: Schema.Boolean,
            rotate: Schema.optional(Schema.Boolean),
        }),
        output: Schema.Struct({ token: Schema.NullOr(Schema.String) }),
        rateLimit: { per: "actor", max: 30, windowMs: 60_000 },
        execute: function* ({ input }) {
            const org = (yield* Actor).org.id;
            const [found] = yield* Effect.promise((): Promise<{ badgeToken: string | null }[]> =>
                db
                    .select({ badgeToken: monitors.badgeToken })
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
            return { token };
        },
    });
};
