import { sql } from "drizzle-orm";
import { boolean, index, integer, pgTable, text } from "drizzle-orm/pg-core";
import { id, ms } from "../columns";

/**
 * One location's part in one round of a monitor: the work first, then its result. The id is the lease. The
 * combined result of a round is a row of `checks`.
 */
export const locationChecks = pgTable(
    "location_checks",
    {
        id: id(),
        monitorId: text("monitor_id").notNull(),
        locationId: text("location_id").notNull(),
        roundAt: ms("round_at").notNull(),
        leasedAt: ms("leased_at"),
        reportedAt: ms("reported_at"),
        ok: boolean("ok"),
        status: integer("status"),
        latencyMs: integer("latency_ms"),
        dnsMs: integer("dns_ms"),
        connectMs: integer("connect_ms"),
        tlsMs: integer("tls_ms"),
        waitMs: integer("wait_ms"),
        downloadMs: integer("download_ms"),
        certDaysLeft: integer("cert_days_left"),
        error: text("error"),
    },
    (t) => [
        index("location_checks_by_monitor").on(t.monitorId, t.roundAt),
        // Rows come in the order of time, so a few pages say where the old ones are.
        index("location_checks_by_age").using("brin", t.roundAt),
        index("location_checks_waiting")
            .on(t.locationId)
            .where(sql`leased_at is null`),
    ],
);
