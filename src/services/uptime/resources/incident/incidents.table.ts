import { index, pgTable, text } from "drizzle-orm/pg-core";
import { ms, org } from "../../columns";

export const incidents = pgTable(
    "incidents",
    {
        id: text("id").primaryKey(),
        orgId: org(),
        monitorId: text("monitor_id").notNull(),
        startedAt: ms("started_at").notNull(),
        resolvedAt: ms("resolved_at"),
        durationMs: ms("duration_ms"),
        reason: text("reason").notNull().default(""),
        /** What else to know about how it went, such as alerts that were dropped unresolved. */
        note: text("note").notNull().default(""),
    },
    (t) => [index("incidents_by_monitor").on(t.monitorId, t.startedAt)],
);
