import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { eq } from "drizzle-orm";
import { PASSWORD_COST } from "../../../pages";
import { statusPages } from "../resources/status-page/status-pages.table";
import { Actor } from "../actor";
import type { Kit } from "../kit";

export const addSetPagePassword = ({ service, db, ownPage }: Kit) =>
    service.action({
        name: "setPagePassword",
        description:
            "Ask for a password to see a status page, or clear it with an empty one. Locked pages have no feed and show nothing else until unlocked.",
        input: Schema.Struct({
            id: Schema.String,
            password: Schema.String.check(Schema.isMaxLength(200)),
        }),
        output: Schema.Struct({ locked: Schema.Boolean }),
        rateLimit: { per: "actor", max: 20, windowMs: 60_000 },
        execute: function* ({ input }) {
            const page = yield* ownPage(input.id, (yield* Actor).org.id);
            if (!page) return yield* new Brick.NotFound({ message: "No such status page" });
            if (input.password !== "" && input.password.length < 6)
                return yield* new Brick.BadRequest({
                    message: "A page password needs 6 characters or more",
                });
            const hash =
                input.password === ""
                    ? null
                    : yield* Effect.promise(() => Bun.password.hash(input.password, PASSWORD_COST));
            yield* Effect.promise(() =>
                db
                    .update(statusPages)
                    .set({ passwordHash: hash, locked: hash !== null })
                    .where(eq(statusPages.id, page.id)),
            );
            return { locked: hash !== null };
        },
    });
