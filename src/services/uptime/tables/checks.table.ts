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
        // HTTP checks only: see web/shared/timing.ts.
        dnsMs: integer("dns_ms"),
        connectMs: integer("connect_ms"),
        tlsMs: integer("tls_ms"),
        waitMs: integer("wait_ms"),
        downloadMs: integer("download_ms"),
        certDaysLeft: integer("cert_days_left"),
        error: text("error"),
        maintenance: boolean("maintenance").notNull().default(false),
        checkedAt: ms("checked_at").notNull(),
    },
    (t) => [index("checks_by_monitor").on(t.monitorId, t.checkedAt)],
);
