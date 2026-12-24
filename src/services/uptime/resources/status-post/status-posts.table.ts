import { boolean, index, pgTable, text } from "drizzle-orm/pg-core";
import { id, org, now } from "../../columns";
import type { Severity } from "../../../../schema";

export const statusPosts = pgTable(
    "status_posts",
    {
        id: id(),
        orgId: org(),
        pageId: text("page_id").notNull(),
        title: text("title").notNull(),
        body: text("body").notNull().default(""),
        severity: text("severity").$type<Severity>().notNull().default("info"),
        resolved: boolean("resolved").notNull().default(false),
        createdAt: now("created_at"),
    },
    (t) => [index("posts_by_page").on(t.pageId)],
);
