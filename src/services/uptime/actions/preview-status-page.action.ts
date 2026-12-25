import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { PublicPage } from "../../../queries";
import { Actor } from "../actor";
import { Queries, Smtp } from "../context";
import { ownPage } from "../helpers";
import { uptime } from "../uptime.service";

export const previewStatusPage = uptime.action({
    name: "previewStatusPage",
    description:
        "One of your status pages as a visitor would see it, password or not, for the editor's preview. Certificate days are included whether or not the page shows them.",
    method: "GET",
    input: Schema.Struct({ id: Schema.String.check(Schema.isMaxLength(100)) }),
    output: PublicPage,
    execute: function* ({ input }) {
        const queries = yield* Queries;
        const { org } = yield* Actor;
        const own = yield* ownPage(input.id, org.id);
        const page = own ? yield* queries.publicPage(own.slug, Date.now(), { certs: true }) : null;
        if (!page) return yield* new Brick.NotFound({ message: "No such status page" });
        const smtp = yield* Smtp;
        const mail = page.subscribe && (yield* Effect.promise(() => smtp.configured()));
        return { ...page, subscribe: mail };
    },
});
