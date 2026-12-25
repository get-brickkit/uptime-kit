import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { isIP } from "node:net";
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { MAX_PATTERN } from "../../../../regex";
import {
    hasLocations,
    isLocated,
    LOCATION_RULES,
    SERVER_LOCATION,
} from "../../../../../web/shared/locations";
import { MIN_INTERVAL_SEC } from "../../../../../web/shared/logic";
import { isFraming, isHost, samePlace } from "../../../../../web/shared/address";
import { parseStatusCodes, redactUrl } from "../../../../logic";
import { DNS_TYPES, HTTP_METHODS, JSON_OPS, MONITOR_TYPES } from "../../../../schema";
import {
    MONITOR_KINDS,
    unhandled,
    type MonitorType,
} from "../../../../../web/shared/monitor-types";
import { channels } from "../channel/channels.table";
import { checks } from "../../tables/checks.table";
import { locationChecks } from "../../tables/location-checks.table";
import { locations } from "../../tables/locations.table";
import { dailyStats } from "../../tables/daily-stats.table";
import { incidents } from "../incident/incidents.table";
import { monitorAlerts } from "../../tables/monitor-alerts.table";
import { parseMatchers } from "../../../../alertmanager";
import { monitors } from "./monitors.table";
import { refuseTarget, type Net } from "../../../../ssrf";
import { Actor } from "../../actor";
import { dropUnset, error, oneOf, HOST, Ids, inOrg, ownIds } from "../../shared";
import { Network } from "../../context";
import { uptime } from "../../uptime.service";

/**
 * The chosen locations as saved: without repeats, and empty when that means the server alone. An error message
 * when one is not the team's, or the monitor's type is not checked from anywhere.
 */
const chosenLocations = (tx: any, ids: unknown, type: MonitorType, orgId: string) =>
    Effect.gen(function* () {
        const list = [...new Set((ids ?? []) as string[])];
        if (!isLocated({ locationIds: list })) return { list: [] as string[] };
        if (!hasLocations(type))
            return { list, problem: `Monitors of type ${type} have no locations` };
        const workers = list.filter((id) => id !== SERVER_LOCATION);
        const rows: unknown[] = yield* tx
            .select({ id: locations.id })
            .from(locations)
            .where(
                and(
                    inArray(locations.id, workers),
                    eq(locations.orgId, orgId),
                    isNotNull(locations.tokenHash),
                ),
            )
            // A removal waits for this save, and then takes the location off this monitor too.
            .for("share");
        return rows.length === workers.length ? { list } : { list, problem: "Unknown location" };
    });

/**
 * The server only guards addresses it connects to itself. A monitor checked from workers alone may name a private
 * one: each worker applies its own guard.
 */
const guardFor = (net: Net, locationIds: readonly string[]): Net =>
    locationIds.length === 0 || locationIds.includes(SERVER_LOCATION)
        ? net
        : { resolve: net.resolve, allowed: () => true };

type Header = { name: string; value: string };
/** Only spaces and tabs may surround a header's value. Any other blank, such as a no-break space, is part of it. */
const trimValue = (value: string) => value.replace(/^[ \t]+|[ \t]+$/g, "");
const hostsIn = (headers: readonly Header[]) =>
    JSON.stringify(
        headers.filter((h) => isHost(h.name)).map((h) => trimValue(h.value).toLowerCase()),
    );

const refuseFraming = (headers: unknown) => {
    const found = ((headers ?? []) as Header[]).find((h) => isFraming(h.name));
    if (found) error.BAD_REQUEST(`Remove the ${found.name} header: Wakebird sets it itself`);
};

const hasQuery = (url: string) => URL.canParse(url) && new URL(url).search !== "";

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

export const monitorProblem = async (net: Net, m: Shape): Promise<string | null> => {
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
        locationIds: { read: true, create: true, update: true, schema: Ids },
        locationRule: { read: true, create: true, update: true, schema: oneOf(LOCATION_RULES) },
        state: { read: true },
        failures: { read: true },
        lastCheckedAt: { read: true },
        createdAt: { read: true, sort: true },
    },
    hooks: {
        beforeCreate: function* ({ data, tx }) {
            const org = (yield* Actor).org.id;
            data.orgId = org;
            refuseFraming(data.headers);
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
            const chosen = yield* chosenLocations(tx, data.locationIds, merged.type, org);
            if (chosen.problem) error.BAD_REQUEST(chosen.problem);
            data.locationIds = chosen.list;
            const { net } = yield* Network;
            const problem = yield* Effect.promise(() =>
                monitorProblem(guardFor(net, chosen.list), merged),
            );
            if (problem) error.BAD_REQUEST(problem);
            if (merged.intervalSec !== undefined && Number(merged.intervalSec) < MIN_INTERVAL_SEC)
                error.BAD_REQUEST(`Checks run at most every ${MIN_INTERVAL_SEC} seconds`);
            if (!(yield* ownIds(tx, channels, data.channelIds, org)))
                error.BAD_REQUEST("Unknown notification channel");
        },
        beforeUpdate: function* ({ id, data, tx }) {
            dropUnset(data);
            const org = (yield* Actor).org.id;
            refuseFraming(data.headers);
            const current = () =>
                tx
                    .select()
                    .from(monitors)
                    .where(and(eq(monitors.id, String(id)), eq(monitors.orgId, org)));
            const [seen]: (typeof monitors.$inferSelect)[] = yield* current();
            if (!seen) return;
            let locationIds = seen.locationIds;
            if (data.locationIds !== undefined) {
                const chosen = yield* chosenLocations(tx, data.locationIds, seen.type, org);
                if (chosen.problem) error.BAD_REQUEST(chosen.problem);
                locationIds = data.locationIds = chosen.list;
            }
            const { net } = yield* Network;
            const problem = yield* Effect.promise(() =>
                monitorProblem(guardFor(net, locationIds), { ...seen, ...data } as Shape),
            );
            if (problem) error.BAD_REQUEST(problem);
            // Locked after the DNS lookup, which can be slow and would hold back this monitor's checks. Until the
            // write, another update must not change the address or the headers read here.
            const [row]: (typeof monitors.$inferSelect)[] = yield* current().for("update");
            if (!row) return;
            // Its last location may be gone since, and the server may not reach every address a location may.
            if (
                data.locationIds === undefined &&
                row.locationIds.join() !== seen.locationIds.join()
            )
                error.BAD_REQUEST("The monitor's locations changed just now. Save again.");
            // An empty update stays empty: Brick answers it with 400.
            if (MONITOR_KINDS[row.type].source === "alerts" && Object.keys(data).length > 0) {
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
                                // Firing, or held after a resolved notice.
                                isNull(monitorAlerts.resolvedAt),
                            ),
                        );
            }
            const given = data.headers as Header[] | undefined;
            // A blank value keeps the saved one. The second of a repeated name keeps the second, and so on.
            const headers = given?.map((h, i) => {
                const same = (other: Header) => other.name.toLowerCase() === h.name.toLowerCase();
                const saved = row.headers.filter(same)[given.slice(0, i).filter(same).length];
                return { name: h.name, value: h.value || (saved?.value ?? "") };
            });
            const changed =
                data.url !== undefined && !samePlace(row.url, String(data.url))
                    ? "the server address changed"
                    : headers && hostsIn(headers) !== hostsIn(row.headers)
                      ? "the Host header changed"
                      : null;
            const carried = given
                ? given.some((h, i) => h.value === "" && headers![i]!.value !== "")
                : row.headers.some((h) => h.value !== "");
            // A saved query is write-only like a header value, and stays in the request while the address does.
            const query = data.url === undefined && hasQuery(row.url);
            const again = [carried && "the header values", query && "the address"].filter(Boolean);
            if (row.type === "http" && changed && again.length > 0)
                error.BAD_REQUEST(
                    `Enter ${again.join(" and ")} again: ${changed}.${carried ? " Remove a header to save without it" : ""}`,
                );
            if (headers) data.headers = headers;
            // An open round was for the old choice, or of a monitor that is now to be quiet.
            if (locationIds.join() !== row.locationIds.join() || data.paused === true) {
                data.roundAt = null;
                data.roundDeadline = null;
                data.undecidedAt = null;
                data.undecidedMs = 0;
                yield* tx
                    .delete(locationChecks)
                    .where(
                        and(
                            eq(locationChecks.monitorId, row.id),
                            isNull(locationChecks.reportedAt),
                        ),
                    );
            }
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
            yield* tx.delete(locationChecks).where(eq(locationChecks.monitorId, key));
            yield* tx.delete(dailyStats).where(eq(dailyStats.monitorId, key));
            yield* tx.delete(incidents).where(eq(incidents.monitorId, key));
            yield* tx.delete(monitorAlerts).where(eq(monitorAlerts.monitorId, key));
        },
    },
});
