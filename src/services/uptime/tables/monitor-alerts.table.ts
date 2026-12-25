import { boolean, index, jsonb, pgTable, text } from "drizzle-orm/pg-core";
import { ms, org } from "../columns";

/** What an Alertmanager monitor knows of each alert, firing or recently resolved. */
export const monitorAlerts = pgTable(
    "monitor_alerts",
    {
        /** `<monitor id>:<fingerprint>` */
        id: text("id").primaryKey(),
        orgId: org(),
        monitorId: text("monitor_id").notNull(),
        name: text("name").notNull(),
        summary: text("summary").notNull(),
        labels: jsonb("labels").$type<Record<string, string>>().notNull(),
        /** Whether the monitor's matchers accept it, and the matchers that said so. */
        matches: boolean("matches").notNull(),
        matchedBy: text("matched_by").notNull(),
        startsAt: ms("starts_at").notNull(),
        endsAt: ms("ends_at"),
        resolvedAt: ms("resolved_at"),
        sentEndsAt: ms("sent_ends_at"),
        seenAt: ms("seen_at").notNull(),
    },
    (t) => [index("monitor_alerts_by_monitor").on(t.monitorId, t.endsAt)],
);
