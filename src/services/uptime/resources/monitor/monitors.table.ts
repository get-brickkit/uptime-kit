import { boolean, index, integer, jsonb, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import type { LocationRule } from "../../../../../web/shared/locations";
import type { Votes } from "../../../../votes";
import { id, ms, org, now } from "../../columns";
import type {
    MonitorType,
    MonitorState,
    Header,
    Tag,
    HTTP_METHODS,
    JSON_OPS,
    DNS_TYPES,
} from "../../../../schema";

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
        /** The secret in the address of a monitor that is called, not probed. */
        pushToken: text("push_token"),
        matchers: text("matchers").notNull().default(""),
        alertExpiryHours: integer("alert_expiry_hours").notNull().default(24),
        components: jsonb("components")
            .$type<{ id: string; name: string }[]>()
            .notNull()
            .default([]),
        degradedIsDown: boolean("degraded_is_down").notNull().default(false),
        alertLastCallAt: ms("alert_last_call_at"),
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
        /** Empty: the server alone. */
        locationIds: jsonb("location_ids").$type<string[]>().notNull().default([]),
        locationRule: text("location_rule").$type<LocationRule>().notNull().default("most"),
        roundAt: ms("round_at"),
        roundDeadline: ms("round_deadline"),
        votes: jsonb("votes").$type<Votes>().notNull().default({}),
        /** The last round, when too few locations answered it to decide. */
        undecidedAt: ms("undecided_at"),
        /** How long it has been undecided, since all answered or enough said up. */
        undecidedMs: integer("undecided_ms").notNull().default(0),
        /** The round in which the check crashed at a location, by location, until that location answers. */
        broken: jsonb("broken").$type<Record<string, number>>().notNull().default({}),
        /** Rounds in a row that no location answered. */
        unanswered: integer("unanswered").notNull().default(0),
        /** When the owners, or a channel of its locations, last heard that its check crashes. By `owners` or channel. */
        brokenTold: jsonb("broken_told").$type<Record<string, number>>().notNull().default({}),
    },
    (t) => [
        index("monitors_by_org").on(t.orgId),
        uniqueIndex("monitors_by_push_token").on(t.pushToken),
        uniqueIndex("monitors_by_badge_token").on(t.badgeToken),
    ],
);
