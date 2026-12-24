import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { eq } from "drizzle-orm";
import { hasToken, txtName } from "../../../domains";
import { statusPages } from "../resources/status-page/status-pages.table";
import { Actor } from "../actor";
import type { Kit } from "../kit";

export const addVerifyPageDomain = ({ service, db, txt, ownPage }: Kit) =>
    service.action({
        name: "verifyPageDomain",
        description:
            "Look up the domain's _uptime-kit TXT record and, when it holds the token, start serving the page there.",
        input: Schema.Struct({ id: Schema.String }),
        output: Schema.Struct({ verified: Schema.Boolean, error: Schema.NullOr(Schema.String) }),
        rateLimit: { per: "actor", max: 20, windowMs: 60_000 },
        execute: function* ({ input }) {
            const page = yield* ownPage(input.id, (yield* Actor).org.id);
            if (!page) return yield* new Brick.NotFound({ message: "No such status page" });
            if (!page.domain || !page.domainToken)
                return yield* new Brick.BadRequest({ message: "Set a domain first" });
            if (page.domainVerifiedAt) return { verified: true, error: null as string | null };
            const records = yield* Effect.tryPromise(() => txt(txtName(page.domain!))).pipe(
                Effect.catch(() => Effect.succeed(null)),
            );
            if (records === null)
                return {
                    verified: false,
                    error: "The DNS lookup failed. Try again in a minute.",
                };
            if (!hasToken(records, page.domainToken))
                return {
                    verified: false,
                    error: `No TXT record at ${txtName(page.domain)} holds the token yet. DNS can take a few minutes to update.`,
                };
            const done = yield* Effect.tryPromise(() =>
                db
                    .update(statusPages)
                    .set({ domainVerifiedAt: Date.now() })
                    .where(eq(statusPages.id, page.id)),
            ).pipe(
                Effect.as(true),
                Effect.catch(() => Effect.succeed(false)),
            );
            return done
                ? { verified: true, error: null }
                : { verified: false, error: "That domain already serves another status page" };
        },
    });
