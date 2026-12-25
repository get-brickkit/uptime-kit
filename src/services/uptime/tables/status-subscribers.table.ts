import { integer, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { id, ms, org, now } from "../columns";

export const statusSubscribers = pgTable(
    "status_subscribers",
    {
        id: id(),
        orgId: org(),
        pageId: text("page_id").notNull(),
        email: text("email").notNull(),
        createdAt: now("created_at"),
        confirmedAt: ms("confirmed_at"),
        mailedAt: now("mailed_at"),
        mails: integer("mails").notNull().default(1),
    },
    (t) => [uniqueIndex("subscribers_by_page_email").on(t.pageId, t.email)],
);
