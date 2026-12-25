import { pgTable, text } from "drizzle-orm/pg-core";

export const setupLink = pgTable("setup_link", {
    id: text("id").primaryKey(),
    tokenHash: text("token_hash").notNull(),
});
