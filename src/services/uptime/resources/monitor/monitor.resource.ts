import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { isIP } from "node:net";
import { and, eq, isNull } from "drizzle-orm";
import { MAX_PATTERN } from "../../../../regex";
import { MIN_INTERVAL_SEC } from "../../../../../web/shared/logic";
import { parseStatusCodes, redactUrl } from "../../../../logic";
import { DNS_TYPES, HTTP_METHODS, JSON_OPS, MONITOR_TYPES } from "../../../../schema";
import {
    MONITOR_KINDS,
    unhandled,
    type MonitorType,
} from "../../../../../web/shared/monitor-types";
import { channels } from "../channel/channels.table";
import { checks } from "../../tables/checks.table";
import { dailyStats } from "../../tables/daily-stats.table";
import { incidents } from "../incident/incidents.table";
import { monitorAlerts } from "../../tables/monitor-alerts.table";
import { parseMatchers } from "../../../../alertmanager";
import { monitors } from "./monitors.table";
import { refuseTarget, type Net } from "../../../../ssrf";
import { Actor } from "../../actor";
import { error, oneOf, HOST, Ids, inOrg, ownIds } from "../../shared";
import { Network } from "../../context";
import { uptime } from "../../uptime.service";

type Shape = {
    type: MonitorType;
    url: string;
    host: string;
    port: number;
    acceptedStatus?: string;
    dnsServer?: string;
    jsonOp?: string;
    jsonExpected?: string;
    matchers?: string;
};

/** An alert counts at once, Alertmanager already waited, and there is nothing to schedule or turn around. */
const ALERT_MONITOR = { retries: 0, intervalSec: 60, invert: false };

const urlProblem = (net: Net, url: string, protocols: string[]) => {
    let host = "";
    try {
        host = new URL(url).hostname;
    } catch {}
    return refuseTarget(net, host, url, protocols);
};

const monitorProblem = async (net: Net, m: Shape): Promise<string | null> => {
    switch (m.type) {
        case "push":
            return null;
        case "alertmanager": {
            const matchers = parseMatchers(m.matchers ?? "");
            return typeof matchers === "string" ? matchers : null;
        }
        case "tcp":
            return HOST.test(m.host.trim()) && m.port >= 1 && m.port <= 65535
                ? refuseTarget(net, m.host.trim())
                : "A TCP monitor needs a host and a port from 1 to 65535";
        case "ping":
            return HOST.test(m.host.trim())
                ? refuseTarget(net, m.host.trim())
                : "A ping monitor needs a host";
        case "dns": {
            if (!HOST.test(m.host.trim())) return "A DNS monitor needs a name to resolve";
            const server = (m.dnsServer ?? "").trim();
            return server !== "" && (!isIP(server) || !net.allowed(server))
                ? "The resolver must be a public IP address"
                : null;
        }
        case "cert":
            return urlProblem(net, m.url, ["https:"]);
        case "websocket":
            return urlProblem(net, m.url, ["ws:", "wss:"]);
        case "http":
            if (m.acceptedStatus !== undefined && !parseStatusCodes(m.acceptedStatus))
                return "Accepted status codes look like 200-299,301";
            if (m.jsonOp === "regex")
                try {
                    new RegExp(m.jsonExpected ?? "");
                    if ((m.jsonExpected ?? "").length > MAX_PATTERN)
                        return `The regular expression is longer than ${MAX_PATTERN} characters`;
                } catch {
                    return "The expected value is not a valid regular expression";
                }
            return urlProblem(net, m.url, ["http:", "https:"]);
        default:
            return unhandled(m.type);
    }
};

export const monitor = Brick.crud(uptime, {
    name: "monitor",
    table: monitors,
    id: monitors.id,
    access: inOrg(monitors),
    fields: {
        id: { read: true, filter: ["eq"] },
        name: {
            read: true,
            create: true,
            update: true,
            schema: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
        },
        type: { read: true, create: true, schema: oneOf(MONITOR_TYPES) },
        url: {
            read: true,
            create: true,
            update: true,
            schema: Schema.String.check(Schema.isMaxLength(2048)),
            scrub: ({ value }) => Effect.sync(() => redactUrl(String(value))),
        },
        host: {
            read: true,
            create: true,
            update: true,
            schema: Schema.String.check(Schema.isMaxLength(253)),
        },
        port: {
            read: true,
            create: true,
            update: true,
            schema: Schema.Int.check(
                Schema.isGreaterThanOrEqualTo(0),
                Schema.isLessThanOrEqualTo(65535),
            ),
        },
        intervalSec: {
            read: true,
            create: true,
            update: true,
            schema: Schema.Int.check(
                Schema.isGreaterThanOrEqualTo(20),
                Schema.isLessThanOrEqualTo(86_400),
            ),
        },
        retries: {
            read: true,
            create: true,
            update: true,
            schema: Schema.Int.check(
                Schema.isGreaterThanOrEqualTo(0),
                Schema.isLessThanOrEqualTo(10),
            ),
        },
        timeoutMs: {
            read: true,
            create: true,
            update: true,
            schema: Schema.Int.check(
                Schema.isGreaterThanOrEqualTo(1000),
                Schema.isLessThanOrEqualTo(60_000),
            ),
        },
        paused: { read: true, create: true, update: true },
        acceptedStatus: {
            read: true,
            create: true,
            update: true,
            schema: Schema.String.check(Schema.isMinLength(3), Schema.isMaxLength(100)),
        },
        method: { read: true, create: true, update: true, schema: oneOf(HTTP_METHODS) },
        headers: {
            read: true,
            create: true,
            update: true,
            schema: Schema.Array(
                Schema.Struct({
                    name: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{1,100}$/)),
                    value: Schema.String.check(Schema.isMaxLength(2000)),
                }),
            ).check(Schema.isMaxLength(20)),
            scrub: ({ value }) =>
                Effect.sync(() =>
                    ((value ?? []) as { name: string }[]).map((h) => ({
                        name: h.name,
                        value: "",
                    })),
                ),
        },
        body: {
            read: true,
            create: true,
            update: true,
            schema: Schema.String.check(Schema.isMaxLength(10_000)),
        },
        ignoreTls: { read: true, create: true, update: true },
        followRedirects: { read: true, create: true, update: true },
        invert: { read: true, create: true, update: true },
        maxResponseMs: {
            read: true,
            create: true,
            update: true,
            schema: Schema.Int.check(
                Schema.isGreaterThanOrEqualTo(0),
                Schema.isLessThanOrEqualTo(60_000),
            ),
        },
        jsonPath: {
            read: true,
            create: true,
            update: true,
            schema: Schema.String.check(Schema.isMaxLength(200)),
        },
        jsonOp: { read: true, create: true, update: true, schema: oneOf(JSON_OPS) },
        jsonExpected: {
            read: true,
            create: true,
            update: true,
            schema: Schema.String.check(Schema.isMaxLength(500)),
        },
        dnsType: { read: true, create: true, update: true, schema: oneOf(DNS_TYPES) },
        dnsServer: {
            read: true,
            create: true,
            update: true,
            schema: Schema.String.check(Schema.isMaxLength(45)),
        },
        pushToken: { read: true },
        matchers: {
            read: true,
            create: true,
            update: true,
            schema: Schema.String.check(Schema.isMaxLength(1000)),
        },
        alertExpiryHours: {
            read: true,
            create: true,
            update: true,
            schema: Schema.Int.check(
                Schema.isGreaterThanOrEqualTo(1),
                Schema.isLessThanOrEqualTo(720),
            ),
        },
        alertLastCallAt: { read: true },
        badgeToken: { read: true },
        retryIntervalSec: {
            read: true,
            create: true,
            update: true,
            schema: Schema.Int.check(
                Schema.isGreaterThanOrEqualTo(0),
                Schema.isLessThanOrEqualTo(86_400),
            ),
        },
        resendMinutes: {
            read: true,
            create: true,
            update: true,
            schema: Schema.Int.check(
                Schema.isGreaterThanOrEqualTo(0),
                Schema.isLessThanOrEqualTo(10_080),
            ),
        },
        description: {
            read: true,
            create: true,
            update: true,
            schema: Schema.String.check(Schema.isMaxLength(500)),
        },
        tags: {
            read: true,
            create: true,
            update: true,
            schema: Schema.Array(
                Schema.Struct({
                    name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(30)),
                    color: Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/)),
                }),
            ).check(Schema.isMaxLength(10)),
        },
        group: {
            read: true,
            create: true,
            update: true,
            filter: ["eq"],
            schema: Schema.String.check(Schema.isMaxLength(60)),
        },
        keyword: {
            read: true,
            create: true,
            update: true,
            schema: Schema.String.check(Schema.isMaxLength(200)),
        },
        keywordMode: {
            read: true,
            create: true,
            update: true,
            schema: oneOf(["include", "exclude"]),
        },
        certWarnDays: {
            read: true,
            create: true,
            update: true,
            schema: Schema.Int.check(
                Schema.isGreaterThanOrEqualTo(1),
                Schema.isLessThanOrEqualTo(365),
            ),
        },
        channelIds: { read: true, create: true, update: true, schema: Ids },
        state: { read: true },
        failures: { read: true },
        lastCheckedAt: { read: true },
        createdAt: { read: true, sort: true },
    },
    hooks: {
        beforeCreate: function* ({ data, tx }) {
            const org = (yield* Actor).org.id;
            data.orgId = org;
            const type = (data.type ?? "http") as MonitorType;
            if (MONITOR_KINDS[type].address === "secret")
                data.pushToken = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString(
                    "base64url",
                );
            if (MONITOR_KINDS[type].source === "alerts") Object.assign(data, ALERT_MONITOR);
            const merged = {
                type: "http",
                url: "",
                host: "",
                port: 0,
                ...data,
            } as Shape & { intervalSec?: unknown };
            const { net } = yield* Network;
            const problem = yield* Effect.promise(() => monitorProblem(net, merged));
            if (problem) error.BAD_REQUEST(problem);
            if (merged.intervalSec !== undefined && Number(merged.intervalSec) < MIN_INTERVAL_SEC)
                error.BAD_REQUEST(`Checks run at most every ${MIN_INTERVAL_SEC} seconds`);
            if (!(yield* ownIds(tx, channels, data.channelIds, org)))
                error.BAD_REQUEST("Unknown notification channel");
        },
        beforeUpdate: function* ({ id, data, tx }) {
            const org = (yield* Actor).org.id;
            const [row]: (typeof monitors.$inferSelect)[] = yield* tx
                .select()
                .from(monitors)
                .where(and(eq(monitors.id, String(id)), eq(monitors.orgId, org)));
            if (!row) return;
            if (MONITOR_KINDS[row.type].source === "alerts") {
                Object.assign(data, ALERT_MONITOR);
                // Looked at again within seconds, so the change shows without waiting for a call.
                if (
                    data.matchers !== undefined ||
                    data.alertExpiryHours !== undefined ||
                    data.paused === false
                )
                    Object.assign(data, { lastCheckedAt: null });
                // Repeats were ignored while paused, so silence then says nothing: the clock starts again.
                if (row.paused && data.paused === false)
                    yield* tx
                        .update(monitorAlerts)
                        .set({ seenAt: Date.now() })
                        .where(
                            and(
                                eq(monitorAlerts.monitorId, row.id),
                                eq(monitorAlerts.orgId, org),
                                isNull(monitorAlerts.endsAt),
                            ),
                        );
            }
            if (data.headers !== undefined)
                data.headers = (data.headers as { name: string; value: string }[]).map((h) => ({
                    name: h.name,
                    value:
                        h.value !== ""
                            ? h.value
                            : (row.headers.find(
                                  (old) => old.name.toLowerCase() === h.name.toLowerCase(),
                              )?.value ?? ""),
                }));
            const { net } = yield* Network;
            const problem = yield* Effect.promise(() =>
                monitorProblem(net, { ...row, ...data } as Shape),
            );
            if (problem) error.BAD_REQUEST(problem);
            if (data.intervalSec !== undefined && Number(data.intervalSec) < MIN_INTERVAL_SEC)
                error.BAD_REQUEST(`Checks run at most every ${MIN_INTERVAL_SEC} seconds`);
            if (
                data.channelIds !== undefined &&
                !(yield* ownIds(tx, channels, data.channelIds, org))
            )
                error.BAD_REQUEST("Unknown notification channel");
        },
        afterDelete: function* ({ id, tx }) {
            const key = String(id);
            yield* tx.delete(checks).where(eq(checks.monitorId, key));
            yield* tx.delete(dailyStats).where(eq(dailyStats.monitorId, key));
            yield* tx.delete(incidents).where(eq(incidents.monitorId, key));
            yield* tx.delete(monitorAlerts).where(eq(monitorAlerts.monitorId, key));
        },
    },
});
