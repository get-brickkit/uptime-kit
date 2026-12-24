import { integer, pgTable, text } from "drizzle-orm/pg-core";

export const dailyStats = pgTable("daily_stats", {
    id: text("id").primaryKey(),
    monitorId: text("monitor_id").notNull(),
    day: text("day").notNull(),
    total: integer("total").notNull().default(0),
    up: integer("up").notNull().default(0),
    latencySum: integer("latency_sum").notNull().default(0),
});
