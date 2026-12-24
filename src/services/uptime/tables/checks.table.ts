import { boolean, index, integer, pgTable, text } from "drizzle-orm/pg-core";
import { id, ms } from "../columns";

export const checks = pgTable(
    "checks",
    {
        id: id(),
        monitorId: text("monitor_id").notNull(),
        ok: boolean("ok").notNull(),
        status: integer("status"),
        latencyMs: integer("latency_ms").notNull(),
        certDaysLeft: integer("cert_days_left"),
        error: text("error"),
        maintenance: boolean("maintenance").notNull().default(false),
        checkedAt: ms("checked_at").notNull(),
    },
    (t) => [index("checks_by_monitor").on(t.monitorId, t.checkedAt)],
);
