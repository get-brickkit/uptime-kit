import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { eq } from "drizzle-orm";
import { newDomainToken, normalizeDomain } from "../../../domains";
import { statusPages } from "../resources/status-page/status-pages.table";
import { Actor } from "../actor";
import type { Kit } from "../kit";

export const addSetPageDomain = ({ service, db, appHost, pageForDomain, ownPage }: Kit) =>
    service.action({
        name: "setPageDomain",
        description:
            "Give a status page a custom domain, or clear it with an empty one. It serves the page once verified.",
        input: Schema.Struct({
            id: Schema.String,
            domain: Schema.String.check(Schema.isMaxLength(253)),
        }),
        output: Schema.Struct({
            domain: Schema.NullOr(Schema.String),
            token: Schema.NullOr(Schema.String),
        }),
        execute: function* ({ input }) {
            const page = yield* ownPage(input.id, (yield* Actor).org.id);
            if (!page) return yield* new Brick.NotFound({ message: "No such status page" });
            if (input.domain.trim() === "") {
                yield* Effect.promise(() =>
                    db
                        .update(statusPages)
                        .set({ domain: null, domainToken: null, domainVerifiedAt: null })
                        .where(eq(statusPages.id, page.id)),
                );
                return { domain: null, token: null };
            }
            const domain = normalizeDomain(input.domain, appHost);
            if (!domain)
                return yield* new Brick.BadRequest({
                    message: "Enter a host name you own, such as status.example.com",
                });
            if ((yield* pageForDomain(domain)) !== null && page.domain !== domain)
                return yield* new Brick.Conflict({
                    message: "That domain already serves another status page",
                });
            if (page.domain === domain) return { domain, token: page.domainToken };
            const token = newDomainToken();
            yield* Effect.promise(() =>
                db
                    .update(statusPages)
                    .set({ domain, domainToken: token, domainVerifiedAt: null })
                    .where(eq(statusPages.id, page.id)),
            );
            return { domain, token };
        },
    });
