import { Schema } from "effect";
import * as Brick from "@brickkit/core";
import { and, eq } from "drizzle-orm";
import { SEVERITIES } from "../../../../schema";
import { statusPages } from "../status-page/status-pages.table";
import { statusPosts } from "./status-posts.table";
import { Actor } from "../../actor";
import { error, oneOf, inOrg } from "../../shared";
import type { Kit } from "../../kit";

export const addStatusPostResource = ({ service }: Kit) =>
    Brick.crud(service, {
        name: "statusPost",
        table: statusPosts,
        id: statusPosts.id,
        access: inOrg(statusPosts),
        fields: {
            id: { read: true },
            pageId: { read: true, create: true, filter: ["eq"] },
            title: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
            },
            body: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMaxLength(5000)),
            },
            severity: {
                read: true,
                create: true,
                update: true,
                schema: oneOf(SEVERITIES),
            },
            resolved: { read: true, create: true, update: true },
            createdAt: { read: true, sort: true },
        },
        hooks: {
            beforeCreate: function* ({ data, tx }) {
                const org = (yield* Actor).org.id;
                data.orgId = org;
                const page: unknown[] = yield* tx
                    .select({ id: statusPages.id })
                    .from(statusPages)
                    .where(
                        and(eq(statusPages.id, String(data.pageId)), eq(statusPages.orgId, org)),
                    );
                if (page.length === 0) error.NOT_FOUND("No such status page");
            },
        },
    });
