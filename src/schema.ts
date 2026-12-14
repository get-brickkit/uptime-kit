import { outboxTable, scheduleTable } from "@brickkit/core";
import { isNotNull } from "drizzle-orm";
import {
    bigint,
    boolean,
    index,
    integer,
    jsonb,
    pgTable,
    text,
    uniqueIndex,
} from "drizzle-orm/pg-core";
import { organization } from "./auth-schema";
import { CHANNEL_KINDS, type ChannelConfig, type ChannelKind } from "./channel-kinds";

const id = () =>
    text("id")
        .primaryKey()
        .$defaultFn(() => crypto.randomUUID());

const ms = (name: string) => bigint(name, { mode: "number" });
const org = () =>
    text("org_id")
        .notNull()
        .references(() => organization.id, { onDelete: "cascade" });
const now = (name: string) =>
    ms(name)
        .notNull()
        .$defaultFn(() => Date.now());

export const MONITOR_TYPES = ["http", "tcp", "cert", "ping", "dns", "push", "websocket"] as const;
export type MonitorType = (typeof MONITOR_TYPES)[number];
export type MonitorState = "pending" | "up" | "down";
export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"] as const;
export const JSON_OPS = ["==", "!=", "contains", "<", ">", "regex"] as const;
export const DNS_TYPES = ["A", "AAAA", "CNAME", "MX", "TXT", "NS"] as const;
export type Tag = { name: string; color: string };
export type Header = { name: string; value: string };

export const monitors = pgTable(
    "monitors",
    {
        id: id(),
        orgId: org(),
        name: text("name").notNull(),
        type: text("type").$type<MonitorType>().notNull().default("http"),
        url: text("url").notNull().default(""),
        host: text("host").notNull().default(""),
        port: integer("port").notNull().default(0),
        intervalSec: integer("interval_sec").notNull().default(60),
        retries: integer("retries").notNull().default(1),
        timeoutMs: integer("timeout_ms").notNull().default(10_000),
        paused: boolean("paused").notNull().default(false),
        acceptedStatus: text("accepted_status").notNull().default("200-399"),
        method: text("method").$type<(typeof HTTP_METHODS)[number]>().notNull().default("GET"),
        headers: jsonb("headers")
            .$type<Header[]>()
            .notNull()
            .$defaultFn(() => []),
        body: text("body").notNull().default(""),
        ignoreTls: boolean("ignore_tls").notNull().default(false),
        followRedirects: boolean("follow_redirects").notNull().default(true),
        invert: boolean("invert").notNull().default(false),
        maxResponseMs: integer("max_response_ms").notNull().default(0),
        jsonPath: text("json_path").notNull().default(""),
        jsonOp: text("json_op").$type<(typeof JSON_OPS)[number]>().notNull().default("=="),
        jsonExpected: text("json_expected").notNull().default(""),
        dnsType: text("dns_type").$type<(typeof DNS_TYPES)[number]>().notNull().default("A"),
        dnsServer: text("dns_server").notNull().default(""),
        pushToken: text("push_token"),
        badgeToken: text("badge_token"),
        retryIntervalSec: integer("retry_interval_sec").notNull().default(0),
        resendMinutes: integer("resend_minutes").notNull().default(0),
        lastAlertAt: ms("last_alert_at"),
        description: text("description").notNull().default(""),
        tags: jsonb("tags")
            .$type<Tag[]>()
            .notNull()
            .$defaultFn(() => []),
        group: text("group_name").notNull().default(""),
        keyword: text("keyword").notNull().default(""),
        keywordMode: text("keyword_mode")
            .$type<"include" | "exclude">()
            .notNull()
            .default("include"),
        certWarnDays: integer("cert_warn_days").notNull().default(14),
        channelIds: jsonb("channel_ids")
            .$type<string[]>()
            .notNull()
            .$defaultFn(() => []),
        state: text("state").$type<MonitorState>().notNull().default("pending"),
        failures: integer("failures").notNull().default(0),
        failingSince: ms("failing_since"),
        lastCheckedAt: ms("last_checked_at"),
        createdAt: now("created_at"),
    },
    (t) => [
        index("monitors_by_org").on(t.orgId),
        uniqueIndex("monitors_by_push_token").on(t.pushToken),
        uniqueIndex("monitors_by_badge_token").on(t.badgeToken),
    ],
);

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

export const dailyStats = pgTable("daily_stats", {
    id: text("id").primaryKey(),
    monitorId: text("monitor_id").notNull(),
    day: text("day").notNull(),
    total: integer("total").notNull().default(0),
    up: integer("up").notNull().default(0),
    latencySum: integer("latency_sum").notNull().default(0),
});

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
    },
    (t) => [index("incidents_by_monitor").on(t.monitorId, t.startedAt)],
);

export { CHANNEL_KINDS, type ChannelConfig, type ChannelKind };

export const channels = pgTable("channels", {
    id: id(),
    orgId: org(),
    name: text("name").notNull(),
    kind: text("kind").$type<ChannelKind>().notNull(),
    config: jsonb("config").$type<ChannelConfig>().notNull().default({}),
    sendOnRecovery: boolean("send_on_recovery").notNull().default(true),
    createdAt: now("created_at"),
});

export const notificationLog = pgTable("notification_log", {
    id: text("id").primaryKey(),
    channelId: text("channel_id").notNull(),
    monitorId: text("monitor_id").notNull(),
    event: text("event").notNull(),
    sentAt: now("sent_at"),
});

export const PAGE_THEMES = ["auto", "light", "dark"] as const;
export type PageTheme = (typeof PAGE_THEMES)[number];

export type Group = { name: string; monitorIds: string[] };

export const statusPages = pgTable(
    "status_pages",
    {
        id: id(),
        orgId: org(),
        slug: text("slug").notNull().unique(),
        title: text("title").notNull(),
        description: text("description").notNull().default(""),
        groups: jsonb("groups")
            .$type<Group[]>()
            .notNull()
            .$defaultFn(() => []),
        domain: text("domain"),
        domainToken: text("domain_token"),
        domainVerifiedAt: ms("domain_verified_at"),
        logoUrl: text("logo_url").notNull().default(""),
        footer: text("footer").notNull().default(""),
        customCss: text("custom_css").notNull().default(""),
        theme: text("theme").$type<PageTheme>().notNull().default("auto"),
        showCertExpiry: boolean("show_cert_expiry").notNull().default(false),
        noindex: boolean("noindex").notNull().default(false),
        passwordHash: text("password_hash"),
        locked: boolean("locked").notNull().default(false),
        createdAt: now("created_at"),
    },
    (t) => [
        uniqueIndex("pages_by_verified_domain").on(t.domain).where(isNotNull(t.domainVerifiedAt)),
    ],
);

export const SEVERITIES = ["info", "minor", "major", "critical"] as const;
export type Severity = (typeof SEVERITIES)[number];

export const statusPosts = pgTable(
    "status_posts",
    {
        id: id(),
        orgId: org(),
        pageId: text("page_id").notNull(),
        title: text("title").notNull(),
        body: text("body").notNull().default(""),
        severity: text("severity").$type<Severity>().notNull().default("info"),
        resolved: boolean("resolved").notNull().default(false),
        createdAt: now("created_at"),
    },
    (t) => [index("posts_by_page").on(t.pageId)],
);

export const MAINTENANCE_KINDS = ["once", "daily", "weekly", "monthly", "manual"] as const;
export type MaintenanceKind = (typeof MAINTENANCE_KINDS)[number];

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

export const outbox = outboxTable("postgres");
export const schedules = scheduleTable("postgres");

export const instanceSettings = pgTable("instance_settings", {
    id: text("id").primaryKey(),
    smtpHost: text("smtp_host").notNull().default(""),
    smtpPort: integer("smtp_port").notNull().default(587),
    smtpSecure: boolean("smtp_secure").notNull().default(false),
    smtpUser: text("smtp_user").notNull().default(""),
    smtpPasswordEnc: text("smtp_password_enc"),
    mailFrom: text("mail_from").notNull().default(""),
    updatedAt: ms("updated_at").notNull(),
    updatedBy: text("updated_by").notNull(),
});
