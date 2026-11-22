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

/** A time in milliseconds since the epoch, a plain number on the wire. Past what a 32-bit integer holds, hence bigint. */
const ms = (name: string) => bigint(name, { mode: "number" });
/** The organization the row belongs to. Deleting the organization deletes its rows. */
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

/** What to watch, and how often. `state` and its counters are written by checks, never by clients. */
export const monitors = pgTable(
    "monitors",
    {
        id: id(),
        /** The organization it belongs to. Every read and write is scoped to it. */
        orgId: org(),
        name: text("name").notNull(),
        type: text("type").$type<MonitorType>().notNull().default("http"),
        /** http, cert and websocket: the address to request. dns: the name to resolve. */
        url: text("url").notNull().default(""),
        /** tcp, ping and dns: where to connect, or the name to resolve. */
        host: text("host").notNull().default(""),
        port: integer("port").notNull().default(0),
        intervalSec: integer("interval_sec").notNull().default(60),
        /** Failed checks in a row that are tolerated before the monitor is down. */
        retries: integer("retries").notNull().default(1),
        timeoutMs: integer("timeout_ms").notNull().default(10_000),
        paused: boolean("paused").notNull().default(false),
        /** http: the accepted status codes, as codes and ranges: `200-299,301`. */
        acceptedStatus: text("accepted_status").notNull().default("200-399"),
        /** http: the request. Header values are secrets: reads scrub them. */
        method: text("method").$type<(typeof HTTP_METHODS)[number]>().notNull().default("GET"),
        headers: jsonb("headers")
            .$type<Header[]>()
            .notNull()
            .$defaultFn(() => []),
        body: text("body").notNull().default(""),
        ignoreTls: boolean("ignore_tls").notNull().default(false),
        followRedirects: boolean("follow_redirects").notNull().default(true),
        /** Upside down: up while the check fails. */
        invert: boolean("invert").notNull().default(false),
        /** Down when the answer takes longer than this many ms. 0 is off. */
        maxResponseMs: integer("max_response_ms").notNull().default(0),
        /** http: a value picked from a JSON body (`a.b[0]`) must satisfy `jsonOp` against `jsonExpected`. */
        jsonPath: text("json_path").notNull().default(""),
        jsonOp: text("json_op").$type<(typeof JSON_OPS)[number]>().notNull().default("=="),
        jsonExpected: text("json_expected").notNull().default(""),
        /** dns: the record type, and an optional resolver address. The expected value is `keyword`. */
        dnsType: text("dns_type").$type<(typeof DNS_TYPES)[number]>().notNull().default("A"),
        dnsServer: text("dns_server").notNull().default(""),
        /** push: the secret in the address the monitored job calls. */
        pushToken: text("push_token"),
        /** Set while badges are on for this monitor: the unguessable part of its badge addresses. */
        badgeToken: text("badge_token"),
        /** Seconds between checks while failing but not yet down. 0 keeps the default quick retry. */
        retryIntervalSec: integer("retry_interval_sec").notNull().default(0),
        /** Alert again every this many minutes while down. 0 is off. */
        resendMinutes: integer("resend_minutes").notNull().default(0),
        /** When the last down alert or reminder went out. */
        lastAlertAt: ms("last_alert_at"),
        description: text("description").notNull().default(""),
        tags: jsonb("tags")
            .$type<Tag[]>()
            .notNull()
            .$defaultFn(() => []),
        group: text("group_name").notNull().default(""),
        /** http: text the body must (`include`) or must not (`exclude`) contain. */
        keyword: text("keyword").notNull().default(""),
        keywordMode: text("keyword_mode")
            .$type<"include" | "exclude">()
            .notNull()
            .default("include"),
        /** cert: down when fewer days than this are left. */
        certWarnDays: integer("cert_warn_days").notNull().default(14),
        channelIds: jsonb("channel_ids")
            .$type<string[]>()
            .notNull()
            .$defaultFn(() => []),
        state: text("state").$type<MonitorState>().notNull().default("pending"),
        failures: integer("failures").notNull().default(0),
        /** When the current run of failures began. It names the incident, so a re-sent event names the same one. */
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

/** One row per monitor and day: what the 30 and 90 day figures are summed from after old checks are pruned. */
export const dailyStats = pgTable("daily_stats", {
    /** `<monitor id>:<day>`, so a check can add to its day with one upsert. */
    id: text("id").primaryKey(),
    monitorId: text("monitor_id").notNull(),
    day: text("day").notNull(),
    total: integer("total").notNull().default(0),
    up: integer("up").notNull().default(0),
    latencySum: integer("latency_sum").notNull().default(0),
});

/** Opened by `uptime.monitorDown`, closed by `uptime.monitorUp`. The id is derived by the check, so a re-sent event writes the same row. */
export const incidents = pgTable(
    "incidents",
    {
        id: text("id").primaryKey(),
        /** The organization it belongs to. Every read and write is scoped to it. */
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
    /** The organization it belongs to. Every read and write is scoped to it. */
    orgId: org(),
    name: text("name").notNull(),
    kind: text("kind").$type<ChannelKind>().notNull(),
    /** What the kind needs (see `CHANNEL_SPECS`): addresses, keys and tokens. Secret values are masked on every read. */
    config: jsonb("config").$type<ChannelConfig>().notNull().default({}),
    /** Tell this channel when a monitor is back up. */
    sendOnRecovery: boolean("send_on_recovery").notNull().default(true),
    createdAt: now("created_at"),
});

/** One row per notification sent, keyed by delivery and channel: a redelivered event skips what already went out. */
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
        /** The organization it belongs to. Every read and write is scoped to it. */
        orgId: org(),
        /** Unique across all organizations: it is the public address. */
        slug: text("slug").notNull().unique(),
        title: text("title").notNull(),
        description: text("description").notNull().default(""),
        groups: jsonb("groups")
            .$type<Group[]>()
            .notNull()
            .$defaultFn(() => []),
        /** A host name of the organization's own, such as status.acme.com, that serves this page once verified. */
        domain: text("domain"),
        /** The value the domain's `_uptime-kit` TXT record must hold to prove the organization controls it. */
        domainToken: text("domain_token"),
        /** When the TXT record was found. Only a verified domain serves the page, and only one page may have it. */
        domainVerifiedAt: ms("domain_verified_at"),
        /** An https address of a logo, shown in the header. Empty for none. */
        logoUrl: text("logo_url").notNull().default(""),
        /** Plain text under the page. */
        footer: text("footer").notNull().default(""),
        /** Styles the public page, cleaned by `safeCss` when saved. */
        customCss: text("custom_css").notNull().default(""),
        theme: text("theme").$type<PageTheme>().notNull().default("auto"),
        /** Show the days left on the certificate of each monitor that checks one. */
        showCertExpiry: boolean("show_cert_expiry").notNull().default(false),
        /** Ask search engines not to list the page. */
        noindex: boolean("noindex").notNull().default(false),
        /** Bun.password hash of the page's password. Never returned by any call: see `locked`. */
        passwordHash: text("password_hash"),
        /** Whether a password is set: what the editor reads instead of the hash. */
        locked: boolean("locked").notNull().default(false),
        createdAt: now("created_at"),
    },
    (t) => [
        uniqueIndex("pages_by_verified_domain").on(t.domain).where(isNotNull(t.domainVerifiedAt)),
    ],
);

export const SEVERITIES = ["info", "minor", "major", "critical"] as const;
export type Severity = (typeof SEVERITIES)[number];

/** A note the operator writes on a status page about an incident. */
export const statusPosts = pgTable(
    "status_posts",
    {
        id: id(),
        /** The organization it belongs to. Every read and write is scoped to it. */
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
    /** The organization it belongs to. Every read and write is scoped to it. */
    orgId: org(),
    title: text("title").notNull(),
    /** `once`: the window itself. The other kinds ignore these two. */
    startsAt: ms("starts_at").notNull().default(0),
    endsAt: ms("ends_at").notNull().default(0),
    /** `once` is one window, `daily`, `weekly` and `monthly` repeat, `manual` lasts while `active` is on. */
    kind: text("kind").$type<MaintenanceKind>().notNull().default("once"),
    /** Repeating windows: when each starts, as local `HH:MM` in `timezone`, and for how long. */
    startTime: text("start_time").notNull().default("00:00"),
    durationMin: integer("duration_min").notNull().default(60),
    /** An IANA zone such as `Europe/Berlin`: the clock `startTime` and the days are read on, daylight saving included. */
    timezone: text("timezone").notNull().default("UTC"),
    /** `weekly`: 0 (Sunday) to 6. */
    weekdays: jsonb("weekdays").$type<number[]>().notNull().default([]),
    /** `monthly`: 1 to 31. A day the month lacks falls on its last day. */
    monthDays: jsonb("month_days").$type<number[]>().notNull().default([]),
    /** Repeating windows only run between these local dates (`YYYY-MM-DD`, inclusive), when set. */
    activeFrom: text("active_from"),
    activeUntil: text("active_until"),
    /** The on/off switch: a `manual` window is in effect while it is on, and any window is skipped while it is off. */
    active: boolean("active").notNull().default(true),
    /** When `active` was last turned on: where a `manual` window began. */
    activatedAt: ms("activated_at").notNull().default(0),
    monitorIds: jsonb("monitor_ids")
        .$type<string[]>()
        .notNull()
        .$defaultFn(() => []),
});

export const outbox = outboxTable("postgres");
export const schedules = scheduleTable("postgres");

/** Instance-wide settings of a self-hosted install: one row, id "instance". Only the mail server for now. */
export const instanceSettings = pgTable("instance_settings", {
    id: text("id").primaryKey(),
    smtpHost: text("smtp_host").notNull().default(""),
    smtpPort: integer("smtp_port").notNull().default(587),
    smtpSecure: boolean("smtp_secure").notNull().default(false),
    smtpUser: text("smtp_user").notNull().default(""),
    /** AES-256-GCM, see `src/mail.ts`. Never returned by any call. */
    smtpPasswordEnc: text("smtp_password_enc"),
    mailFrom: text("mail_from").notNull().default(""),
    updatedAt: ms("updated_at").notNull(),
    updatedBy: text("updated_by").notNull(),
});
