import { pgTable, text } from "drizzle-orm/pg-core";
import { now } from "../columns";

export const notificationLog = pgTable("notification_log", {
    id: text("id").primaryKey(),
    channelId: text("channel_id").notNull(),
    monitorId: text("monitor_id").notNull(),
    event: text("event").notNull(),
    sentAt: now("sent_at"),
});
