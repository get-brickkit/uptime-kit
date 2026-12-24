import { Schema } from "effect";
import * as Brick from "@brickkit/core";
import { eq } from "drizzle-orm";
import { LOGO_PATTERN, MAX_CSS_BYTES, MAX_FOOTER, safeCss } from "../../../../pages";
import { PAGE_THEMES } from "../../../../schema";
import { monitors } from "../monitor/monitors.table";
import { statusPages } from "./status-pages.table";
import { statusPosts } from "../status-post/status-posts.table";
import { Actor } from "../../actor";
import { error, oneOf, SLUG, Ids, inOrg, ownIds } from "../../shared";
import type { Kit } from "../../kit";

export const addStatusPageResource = ({ service }: Kit) => {
    const monitorIdsOf = (groups: unknown) => [
        ...new Set(((groups ?? []) as { monitorIds: string[] }[]).flatMap((g) => g.monitorIds)),
    ];

    const cleanCss = (data: Record<string, unknown>) => {
        if (typeof data.customCss !== "string") return;
        if (Buffer.byteLength(data.customCss) > MAX_CSS_BYTES)
            error.BAD_REQUEST(`Custom CSS can be ${MAX_CSS_BYTES / 1024} KB at most`);
        data.customCss = safeCss(data.customCss);
    };

    return Brick.crud(service, {
        name: "statusPage",
        table: statusPages,
        id: statusPages.id,
        access: inOrg(statusPages),
        fields: {
            id: { read: true, filter: ["eq"] },
            slug: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isPattern(new RegExp(SLUG))),
            },
            title: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
            },
            description: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMaxLength(1000)),
            },
            groups: {
                read: true,
                create: true,
                update: true,
                schema: Schema.Array(
                    Schema.Struct({
                        name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
                        monitorIds: Ids,
                    }),
                ).check(Schema.isMaxLength(50)),
            },
            logoUrl: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(
                    Schema.isPattern(new RegExp(LOGO_PATTERN)),
                    Schema.isMaxLength(2000),
                ),
            },
            footer: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMaxLength(MAX_FOOTER)),
            },
            customCss: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMaxLength(MAX_CSS_BYTES)),
            },
            theme: { read: true, create: true, update: true, schema: oneOf(PAGE_THEMES) },
            showCertExpiry: { read: true, create: true, update: true },
            noindex: { read: true, create: true, update: true },
            locked: { read: true },
            domain: { read: true },
            domainToken: { read: true },
            domainVerifiedAt: { read: true },
        },
        hooks: {
            beforeCreate: function* ({ data, tx }) {
                const org = (yield* Actor).org.id;
                data.orgId = org;
                const taken: unknown[] = yield* tx
                    .select({ id: statusPages.id })
                    .from(statusPages)
                    .where(eq(statusPages.slug, String(data.slug)));
                if (taken.length) error.CONFLICT("That address is taken");
                if (!(yield* ownIds(tx, monitors, monitorIdsOf(data.groups), org)))
                    error.BAD_REQUEST("Unknown monitor");
                cleanCss(data);
            },
            beforeUpdate: function* ({ id, data, tx }) {
                const org = (yield* Actor).org.id;
                cleanCss(data);
                if (data.slug !== undefined) {
                    const taken = (yield* tx
                        .select({ id: statusPages.id })
                        .from(statusPages)
                        .where(eq(statusPages.slug, String(data.slug)))) as { id: string }[];
                    if (taken.some((row) => row.id !== String(id)))
                        error.CONFLICT("That address is taken");
                }
                if (
                    data.groups !== undefined &&
                    !(yield* ownIds(tx, monitors, monitorIdsOf(data.groups), org))
                )
                    error.BAD_REQUEST("Unknown monitor");
            },
            afterDelete: function* ({ id, tx }) {
                yield* tx.delete(statusPosts).where(eq(statusPosts.pageId, String(id)));
            },
        },
    });
};
