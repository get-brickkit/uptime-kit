import { index, pgTable, text, timestamp } from "drizzle-orm/pg-core";

export const organization = pgTable(
    "organization",
    {
        id: text("id").primaryKey(),
        name: text("name").notNull(),
        slug: text("slug").notNull().unique(),
        logo: text("logo"),
        createdAt: timestamp("created_at").notNull(),
        metadata: text("metadata"),
    },
    (table) => [index("organization_slug_idx").on(table.slug)],
);
