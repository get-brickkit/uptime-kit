import { boolean, integer, jsonb, pgTable, text } from "drizzle-orm/pg-core";
import { id, ms, org } from "../../columns";
import type { MaintenanceKind } from "../../../../schema";

export const maintenance = pgTable("maintenance", {
    id: id(),
    orgId: org(),
    title: text("title").notNull(),
    startsAt: ms("starts_at").notNull().default(0),
    endsAt: ms("ends_at").notNull().default(0),
    kind: text("kind").$type<MaintenanceKind>().notNull().default("once"),
    startTime: text("start_time").notNull().default("00:00"),
    durationMin: integer("duration_min").notNull().default(60),
    timezone: text("timezone").notNull().default("UTC"),
    weekdays: jsonb("weekdays").$type<number[]>().notNull().default([]),
    monthDays: jsonb("month_days").$type<number[]>().notNull().default([]),
    activeFrom: text("active_from"),
    activeUntil: text("active_until"),
    active: boolean("active").notNull().default(true),
    activatedAt: ms("activated_at").notNull().default(0),
    monitorIds: jsonb("monitor_ids")
        .$type<string[]>()
        .notNull()
        .$defaultFn(() => []),
});
