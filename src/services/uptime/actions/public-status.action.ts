import { Schema } from "effect";
import * as Brick from "@brickkit/core";
import { safeCss, unlocked } from "../../../pages";
import { PublicPage } from "../../../queries";
import { SLUG } from "../shared";
import type { Kit } from "../kit";

export const addPublicStatus = ({ service, secret, queries, lockRow }: Kit) =>
    service.action({
        // Many visitors share one address during an outage, and this is the page they come to read,
        // so a per-address limit would lock them out when the page matters most.
        // oxlint-disable-next-line brick/public-rate-limit
        name: "publicStatus",
        description:
            "A status page for the public: states and uptime, nothing private. A page with a password answers with its title and `locked` until given a token from unlockPage.",
        method: "GET",
        public: true,
        input: Schema.Struct({
            slug: Schema.String.check(Schema.isPattern(new RegExp(SLUG))),
            token: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
        }),
        output: PublicPage,
        execute: function* ({ input }) {
            const row = yield* lockRow(input.slug);
            if (!row) return yield* new Brick.NotFound({ message: "No such status page" });
            if (
                row.passwordHash &&
                !unlocked(secret, { id: row.id, passwordHash: row.passwordHash }, input.token)
            )
                return {
                    title: row.title,
                    description: "",
                    logoUrl: row.logoUrl,
                    footer: row.footer,
                    customCss: safeCss(row.customCss),
                    theme: row.theme,
                    locked: true,
                    overall: "unknown" as const,
                    groups: [],
                    incidents: [],
                    maintenance: [],
                    posts: [],
                };
            const page = yield* queries.publicPage(input.slug);
            if (!page) return yield* new Brick.NotFound({ message: "No such status page" });
            return page;
        },
    });
