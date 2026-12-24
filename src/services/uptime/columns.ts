import { bigint, text } from "drizzle-orm/pg-core";
import { organization } from "./tables/organization.table";

export const id = () =>
    text("id")
        .primaryKey()
        .$defaultFn(() => crypto.randomUUID());

export const ms = (name: string) => bigint(name, { mode: "number" });
export const org = () =>
    text("org_id")
        .notNull()
        .references(() => organization.id, { onDelete: "cascade" });
export const now = (name: string) =>
    ms(name)
        .notNull()
        .$defaultFn(() => Date.now());
