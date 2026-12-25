import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { safeCss, unlocked } from "../../../pages";
import { PublicPage } from "../../../queries";
import { lookSettings } from "../../../../web/shared/designs";
import { SLUG } from "../shared";
import { Queries, Settings, Smtp } from "../context";
import { lockRow } from "../helpers";
import { uptime } from "../uptime.service";

export const publicStatus = uptime.action({
    // Behind a proxy that does not send x-forwarded-for, all visitors would share one counter.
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
        const { secret } = yield* Settings;
        const queries = yield* Queries;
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
                look: lookSettings(row),
                locked: true,
                subscribe: false,
                overall: "unknown" as const,
                groups: [],
                incidents: [],
                maintenance: [],
                posts: [],
            };
        const page = yield* queries.publicPage(input.slug);
        if (!page) return yield* new Brick.NotFound({ message: "No such status page" });
        const smtp = yield* Smtp;
        const mail = page.subscribe && (yield* Effect.promise(() => smtp.configured()));
        return { ...page, subscribe: mail };
    },
});
