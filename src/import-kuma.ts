import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChannelConfig, ChannelKind } from "../web/shared/channel-kinds";
import { APPRISE_URL } from "./channels";
import {
    ImportError,
    Losses,
    NOT_COMPARED,
    NOT_PUBLISHED,
    SWITCHED_OFF,
    bool,
    clamp,
    eachRow,
    emptyPlan,
    headerList,
    isObject,
    readArray,
    readObject,
    str,
    tagColor,
    toNumber,
    withoutEqual,
    warn,
    type Plan,
    type PlanWindow,
} from "./import-plan";
import { validTimezone, zonedToUtc } from "../web/shared/maintenance";
import { DNS_TYPES, JSON_OPS } from "./schema";
import type { MonitorSpec } from "./writes";
import { slugOf } from "./writes";

type Row = Record<string, any>;

/** The first of these names a row has a value under: Uptime Kuma writes `retryInterval` in a backup and `retry_interval` in its database. */
const pick = (row: Row, ...names: string[]) => {
    for (const name of names) if (row[name] !== undefined && row[name] !== null) return row[name];
    return undefined;
};
const text = (row: Row, ...names: string[]) => str(pick(row, ...names)).trim();
const int = (row: Row, fallback: number, ...names: string[]) =>
    toNumber(pick(row, ...names)) ?? fallback;

const DAY_MS = 86_400_000;
export const HISTORY_DAYS = 90;

const APPRISE_NEEDS_SERVER =
    "apprise notifications need an Apprise API server, which Uptime Kuma does not keep. Add an Apprise channel with your server's address and paste the URL from this notification";

// The server address is shown to the whole team, so only a plain host and path may go into it.
const PLAIN_HOST = /^([\w.-]+|\[[\da-f:.]+\])(:\d+)?$/i;
const PLAIN_SEGMENT = /^[\w.~-]+$/;
const PLAIN_TAGS = /^[\w ,+-]*$/;

/** Only an `apprise://` or `apprises://` URL names an Apprise API server and a key on it. */
function kumaApprise(address: string) {
    // Kuma hands the whole field to Apprise, which also reads a list; a channel holds one server and key.
    if (!/^apprises?:/i.test(address) || !APPRISE_URL.test(address) || !URL.canParse(address))
        return APPRISE_NEEDS_SERVER;
    const url = new URL(address);
    const path = url.pathname.split("/").filter(Boolean);
    const key = url.searchParams.get("token") ?? url.searchParams.get("to") ?? path.pop() ?? "";
    const tag = url.searchParams.get("tags");
    if (
        !key ||
        !PLAIN_HOST.test(url.host) ||
        !path.every((part) => PLAIN_SEGMENT.test(part)) ||
        !PLAIN_TAGS.test(tag ?? "")
    )
        return APPRISE_NEEDS_SERVER;
    const login = url.username || url.password ? `${url.username}:${url.password}` : "";
    const scheme = url.protocol === "apprises:" ? "https" : "http";
    return {
        kind: "apprise" as const,
        config: {
            server: [`${scheme}://${url.host}`, ...path].join("/"),
            key,
            ...(tag ? { tag } : {}),
            ...(login ? { login: unescapeLogin(login) } : {}),
        },
    };
}

const unescapeLogin = (login: string) => {
    try {
        return decodeURIComponent(login);
    } catch {
        return login;
    }
};

function kumaChannel(config: Row): { kind: ChannelKind; config: ChannelConfig } | string {
    const type = str(config.type).toLowerCase();
    const s = (...names: string[]) => text(config, ...names);
    const need = (kind: ChannelKind, values: Record<string, string>) =>
        Object.values(values).some((v) => v === "")
            ? `${type} notification has no ${Object.entries(values).find(([, v]) => v === "")![0]}`
            : { kind, config: Object.fromEntries(Object.entries(values).filter(([, v]) => v)) };
    switch (type) {
        case "discord":
            return need("discord", { url: s("discordWebhookUrl") });
        case "slack":
            return need("slack", { url: s("slackwebhookURL", "slackWebhookURL") });
        case "webhook": {
            const headers = Object.entries(readObject(config.webhookAdditionalHeaders) ?? {})
                .map(([k, v]) => `${k}: ${str(v)}`)
                .join("\n");
            return need("webhook", {
                url: s("webhookURL", "webhookUrl"),
                ...(headers ? { headers } : {}),
            });
        }
        case "telegram":
            return need("telegram", {
                botToken: s("telegramBotToken"),
                chatId: s("telegramChatID"),
                ...(s("telegramMessageThreadID") ? { threadId: s("telegramMessageThreadID") } : {}),
            });
        case "smtp":
            return need("email", { email: s("smtpTo").split(/[,;\s]+/)[0] ?? "" });
        case "teams":
            return need("teams", { url: s("webhookUrl", "webhookURL") });
        case "pagerduty":
            return need("pagerduty", { routingKey: s("pagerdutyIntegrationKey") });
        case "pushover":
            return need("pushover", {
                userKey: s("pushoveruserkey"),
                appToken: s("pushoverapptoken"),
                ...(s("pushoverpriority") ? { priority: s("pushoverpriority") } : {}),
            });
        case "ntfy":
            return need("ntfy", {
                server: s("ntfyserverurl") || "https://ntfy.sh",
                topic: s("ntfytopic"),
                ...(s("ntfyaccesstoken") && s("ntfyAuthenticationMethod") === "accessToken"
                    ? { token: s("ntfyaccesstoken") }
                    : {}),
                ...(s("ntfyPriority") ? { priority: s("ntfyPriority") } : {}),
            });
        case "gotify":
            return need("gotify", {
                server: s("gotifyserverurl"),
                appToken: s("gotifyapplicationToken"),
                ...(s("gotifyPriority") ? { priority: s("gotifyPriority") } : {}),
            });
        case "googlechat":
            return need("google_chat", { url: s("googleChatWebhookURL") });
        case "matrix":
            return need("matrix", {
                homeserver: s("homeserverUrl"),
                roomId: s("internalRoomId"),
                accessToken: s("accessToken"),
            });
        case "mattermost":
            return need("mattermost", { url: s("mattermostWebhookUrl") });
        case "rocket.chat":
            return need("rocketchat", { url: s("rocketwebhookURL") });
        case "apprise":
            return kumaApprise(s("appriseURL"));
        case "opsgenie":
            return need("opsgenie", {
                apiKey: s("opsgenieApiKey"),
                region: s("opsgenieRegion") === "eu" ? "eu" : "us",
            });
        default:
            return `${config.type || "this"} notifications are not supported`;
    }
}

type Option = readonly [key: string, label: string, ...defaults: unknown[]];
/** Settings of a notification that Wakebird has no place for, with the values that Uptime Kuma saves by itself. */
const NOT_COPIED: Record<string, readonly Option[]> = {
    discord: [
        ["discordUsername", "bot name"],
        ["discordPrefixMessage", "message prefix"],
        ["discordChannelType", "thread or forum post", "channel"],
        ["threadId", "thread or forum post"],
        ["postName", "thread or forum post"],
        ["discordUseMessageTemplate", "message template"],
        ["discordMessageFormat", "message format", "normal"],
        ["discordSuppressNotifications", "silent messages"],
        ["disableUrl", "hidden address"],
    ],
    slack: [
        ["slackchannel", "channel"],
        ["slackusername", "bot name"],
        ["slackiconemo", "icon"],
        ["slackchannelnotify", "channel mention"],
        ["slackbutton", "button"],
        ["slackUseTemplate", "message template"],
        ["slackIncludeGroupName", "group name"],
    ],
    webhook: [
        ["httpMethod", "HTTP method", "post", "POST"],
        ["webhookContentType", "body format", "json"],
        ["webhookCustomBody", "custom body"],
    ],
    telegram: [
        ["telegramSendSilently", "silent messages"],
        ["telegramProtectContent", "content protection"],
        ["telegramServerUrl", "own Bot API server", "https://api.telegram.org"],
        ["telegramUseTemplate", "message template"],
    ],
    smtp: [
        ["smtpCC", "CC"],
        ["smtpBCC", "BCC"],
        ["customSubject", "subject"],
        ["customBody", "body"],
        ["smtpAdditionalHeaders", "extra headers"],
    ],
    teams: [["teamsEnableTags", "tags"]],
    pagerduty: [
        [
            "pagerdutyIntegrationUrl",
            "service address, such as the EU region",
            "https://events.pagerduty.com/v2/enqueue",
        ],
        ["pagerdutyPriority", "severity", "warning"],
    ],
    pushover: [
        ["pushoverdevice", "device"],
        ["pushovertitle", "title"],
        ["pushoversounds", "sound", "pushover"],
        ["pushoversounds_up", "recovery sound", "pushover"],
        ["pushoverttl", "expiry"],
    ],
    ntfy: [
        ["ntfyusername", "user name and password"],
        ["ntfypassword", "user name and password"],
        ["ntfyIcon", "icon"],
        ["ntfyCall", "phone call"],
        ["ntfyPriorityDown", "priority when down"],
        ["ntfyUseTemplate", "message template"],
    ],
    googlechat: [["googleChatUseTemplate", "message template"]],
    matrix: [["matrixUseTemplate", "message template"]],
    mattermost: [
        ["mattermostchannel", "channel"],
        ["mattermostusername", "bot name"],
        ["mattermosticonemo", "icon"],
        ["mattermosticonurl", "icon"],
    ],
    "rocket.chat": [
        ["rocketchannel", "channel"],
        ["rocketusername", "bot name"],
        ["rocketiconemo", "icon"],
        ["rocketbutton", "button"],
    ],
    apprise: [["title", "custom title"]],
    opsgenie: [["opsgeniePriority", "priority", "3", 3]],
};

/** Whether a setting was changed. `0`, `"0"` and `false` are how Uptime Kuma writes "off". */
const isSet = (value: unknown, defaults: readonly unknown[] = []) =>
    !["", "0", "false", "[]", "{}"].includes(str(value).trim()) && !defaults.includes(value);

function channelLosses(losses: Losses, name: string, config: Row) {
    const type = str(config.type).toLowerCase();
    for (const [key, label, ...defaults] of NOT_COPIED[type] ?? [])
        if (isSet(config[key], defaults))
            losses.add("Channel settings that were not copied", name, label);
    if (type === "smtp") {
        losses.add(
            "Email alerts keep only the recipient: Wakebird sends mail from its own server, so the SMTP settings were not copied",
            name,
        );
        if (
            str(config.smtpTo)
                .split(/[,;\s]+/)
                .filter(Boolean).length > 1
        )
            losses.add(
                "An email channel has one address, so only the first recipient gets alerts. Add a channel for each of the others",
                name,
            );
    }
    if (type === "pagerduty" && config.pagerdutyAutoResolve !== "resolve")
        losses.add("Wakebird resolves the PagerDuty incident when the monitor recovers", name);
    if (type === "webhook") {
        losses.add(
            "Webhooks get Wakebird's own JSON, not Uptime Kuma's. Change what receives them, or set a body template",
            name,
        );
        if (readObject(config.webhookAdditionalHeaders) === null)
            losses.add("The extra headers could not be read and were left out", name);
    }
    // An apprise:// query key that starts with + is a header for the Apprise server.
    if (type === "apprise" && /[?&](\+|%2B)/i.test(str(config.appriseURL)))
        losses.add("Channel settings that were not copied", name, "custom headers in the URL");
}

interface KumaData {
    notifications: unknown;
    monitors: unknown;
    proxies: unknown;
}

const NO_MONITOR: Record<string, string> = {
    docker: "docker",
    steam: "game server",
    gamedig: "game server",
    mqtt: "MQTT",
    sqlserver: "SQL Server",
    postgres: "database",
    mysql: "database",
    mongodb: "database",
    redis: "database",
    radius: "RADIUS",
    "real-browser": "browser",
    grpc: "gRPC",
    "grpc-keyword": "gRPC",
    "tailscale-ping": "Tailscale",
    "kafka-producer": "Kafka",
    rabbitmq: "RabbitMQ",
    smtp: "SMTP",
    snmp: "SNMP",
    manual: "manual",
    "group-sla": "group",
};

const AUTH: Record<string, string> = {
    mtls: "a client certificate (mTLS)",
    ntlm: "NTLM",
    "oauth2-cc": "OAuth2",
};
const CONTENT_TYPE: Record<string, string> = {
    json: "application/json",
    form: "application/x-www-form-urlencoded",
    xml: "text/xml; charset=utf-8",
};
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"] as const;
const SIMPLE_PATH = /^\$?(?:[\w-]+)?(?:\.[\w-]+|\[\d+\])*$/;

const nameOf = (m: Row) => text(m, "name") || `Monitor ${m.id}`;

/** What Uptime Kuma does for a website and Wakebird does not. */
function httpLosses(losses: Losses, name: string, m: Row, type: string) {
    if (isSet(pick(m, "cacheBust", "cache_bust")))
        losses.add(
            "Uptime Kuma added a random value to the address to get past caches. Wakebird does not",
            name,
        );
    if (![0, 10].includes(int(m, 10, "maxredirects")))
        losses.add("The limit on redirects was not copied. Wakebird follows up to 5", name);
    if (isSet(pick(m, "saveResponse", "save_response")))
        losses.add("Wakebird does not save responses", name);
    if (
        type === "json-query" &&
        isSet(pick(m, "retryOnlyOnStatusCodeFailure", "retry_only_on_status_code_failure"))
    )
        losses.add("Retries happen after every failure, not only after a bad status code", name);
}

/** What Uptime Kuma sends along with the headers a person typed. */
function sentByKuma(losses: Losses, name: string, m: Row, hasBody: boolean) {
    const sent: { name: string; value: string }[] = [];
    const method = text(m, "authMethod", "auth_method");
    const user = str(pick(m, "basic_auth_user", "basicAuthUser"));
    const password = str(pick(m, "basic_auth_pass", "basicAuthPass"));
    const token = text(m, "bearer_token", "bearerToken");
    if (method === "basic" && (user || password))
        sent.push({
            name: "Authorization",
            value: `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`,
        });
    else if (method === "bearer" && token)
        sent.push({ name: "Authorization", value: `Bearer ${token}` });
    else if (method !== "" && method !== "null")
        losses.add(
            "The sign-in was not copied, so these monitors may report a refused request as down",
            name,
            AUTH[method] ??
                (["basic", "bearer"].includes(method) ? "it is empty" : "an unknown kind"),
        );
    if (hasBody) {
        const encoding = text(m, "httpBodyEncoding", "http_body_encoding") || "json";
        const type = CONTENT_TYPE[encoding];
        if (type) sent.push({ name: "Content-Type", value: type });
        else losses.add("The encoding of the request body was not copied", name);
    }
    return sent;
}

function acceptedCodes(losses: Losses, name: string, m: Row) {
    const list = readArray(pick(m, "accepted_statuscodes", "accepted_statuscodes_json"));
    if (list === null) {
        losses.add("The accepted status codes could not be read. 200-299 is used", name);
        return "200-299";
    }
    const codes = list.map(str);
    const accepted = codes.filter((c) => /^[1-5]\d\d(-[1-5]\d\d)?$/.test(c));
    if (accepted.length < codes.length)
        losses.add("An accepted status code that is not one was dropped", name);
    if (accepted.length > 0) return accepted.join(",");
    return codes.length > 0 ? "200-299" : undefined;
}

function dnsServer(losses: Losses, name: string, m: Row) {
    const servers = text(m, "dns_resolve_server", "dnsResolveServer")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    const server = servers.find((s) => isIP(s));
    if (servers.length > 0 && !server)
        losses.add(
            "The resolver has a name and not an IP address. Wakebird asks its own resolver",
            name,
        );
    else if (servers.length > 1) losses.add("Only one resolver was kept", name);
    if (![0, 53].includes(int(m, 53, "port")))
        losses.add("Resolvers are asked on port 53, not on their own port", name);
    return server;
}

function tagsOf(losses: Losses, name: string, raw: unknown) {
    const list = raw === undefined || raw === null ? [] : Array.isArray(raw) ? raw : [null];
    const tags = list.flatMap((t: unknown) => {
        const label = isObject(t) ? str(t.name).trim() : "";
        if (!isObject(t) || !label) {
            losses.add("A tag could not be read and was left out", name);
            return [];
        }
        const value = str(t.value);
        const full = value ? `${label}:${value}` : label;
        return [{ name: losses.cut(full, 30, name, "a tag"), color: tagColor(t.color) }];
    });
    if (tags.length > 10) losses.add("Only the first 10 tags were kept", name);
    return tags.slice(0, 10);
}

/** As the schema of a maintenance window has it. One more is collected, so that the check still sees too many. */
const MAX_IN_WINDOW = 100;

/** The monitors by id, with the groups above and below them. Uptime Kuma lets what is set on a group count for all in it. */
function familyOf(monitors: unknown) {
    const rows = (Array.isArray(monitors) ? monitors : []).filter(isObject);
    const byId = new Map(rows.map((m) => [String(m.id), m]));
    const parentOf = (m: Row) => {
        const parent = byId.get(String(m.parent));
        return parent?.type === "group" ? parent : undefined;
    };
    const pausedGroups = new Map<Row, boolean>();
    /** Each group is asked once, however many monitors are in it. */
    const isPausedIn = (m: Row): boolean => {
        const path = new Set<Row>();
        let g = parentOf(m);
        while (g && !path.has(g) && !pausedGroups.has(g) && !isPaused(g)) {
            path.add(g);
            g = parentOf(g);
        }
        const isAbove = g !== undefined && !path.has(g) && (pausedGroups.get(g) ?? isPaused(g));
        for (const passed of path) pausedGroups.set(passed, isAbove);
        return isAbove;
    };
    return {
        parentOf,
        isPausedIn,
        monitors: rows.filter((m) => m.type !== "group"),
        groups: rows.filter((m) => m.type === "group"),
        isGroup: (id: unknown) => byId.get(String(id))?.type === "group",
        nameOf: (id: unknown) => {
            const m = byId.get(String(id));
            return m ? nameOf(m) : `Monitor ${id}`;
        },
        /**
         * The refs of the monitor, or of the monitors in the group and in the groups below it. More than a window can
         * have are not collected. So a full group ends the walk up: the groups above it are full too.
         */
        refsWithin: (imported: ReadonlySet<string>) => {
            const inside = new Map<Row, string[]>();
            for (const m of rows) {
                const ref = `m:${m.id}`;
                if (m.type === "group" || !imported.has(ref)) continue;
                for (let g = parentOf(m); g; g = parentOf(g)) {
                    const refs = inside.get(g) ?? [];
                    if (refs.length > MAX_IN_WINDOW || refs.at(-1) === ref) break;
                    refs.push(ref);
                    inside.set(g, refs);
                }
            }
            return (id: unknown): readonly string[] => {
                const row = byId.get(String(id));
                if (row?.type === "group") return inside.get(row) ?? [];
                return imported.has(`m:${id}`) ? [`m:${id}`] : [];
            };
        },
    };
}

const isPaused = (m: Row) => pick(m, "active") !== undefined && !bool(pick(m, "active"));
const linkedTo = (m: Row) =>
    Object.entries(readObject(m.notificationIDList) ?? {})
        .filter(([, on]) => on)
        .map(([id]) => `n:${id}`);

function kumaToPlan(plan: Plan, losses: Losses, data: KumaData) {
    eachRow(
        losses,
        "channel",
        data.notifications,
        (n) => n.name,
        (n) => {
            const name = str(n.name).trim() || `Notification ${n.id}`;
            const config = readObject(n.config);
            const made = config ? kumaChannel(config) : "its settings could not be read";
            if (!config || typeof made === "string") {
                const reason = typeof made === "string" ? made : "";
                plan.skipped.push({ kind: "channel", name, reason });
                return;
            }
            channelLosses(losses, name, config);
            if (bool(pick(n, "isDefault", "is_default")))
                losses.add(
                    "Wakebird has no channels that are on for every new monitor. Choose them when you add one",
                    name,
                );
            plan.channels.push({
                ref: `n:${n.id}`,
                name: losses.cut(name, 100, name, "name"),
                sendOnRecovery: true,
                ...made,
            });
        },
    );

    const family = familyOf(data.monitors);
    eachRow(losses, "monitor", data.monitors, nameOf, (m) => {
        const type = text(m, "type");
        if (type !== "group") readMonitor(plan, losses, family, m, type);
    });

    const imported = new Set(plan.monitors.map((m) => m.ref));
    const usedGroups = new Set<Row>();
    for (const m of family.monitors)
        if (imported.has(`m:${m.id}`))
            for (let g = family.parentOf(m); g && !usedGroups.has(g); g = family.parentOf(g))
                usedGroups.add(g);
    for (const g of family.groups) {
        losses.next();
        const name = nameOf(g);
        const parent = family.parentOf(g);
        if (parent)
            losses.add(
                "Wakebird has no groups inside groups. Each monitor keeps the nearest one",
                name,
                `was in ${nameOf(parent)}`,
            );
        if (linkedTo(g).length > 0)
            losses.add(
                "A group sends no alerts of its own in Wakebird, only its monitors do",
                name,
            );
        if (text(g, "description") || (Array.isArray(g.tags) && g.tags.length > 0))
            losses.add("The description and tags of a group were not copied", name);
        if (!usedGroups.has(g))
            plan.skipped.push({
                kind: "monitor",
                name,
                reason: "the group has no monitor that can be imported",
            });
    }

    eachRow(
        losses,
        "monitor",
        data.proxies,
        () => "A proxy",
        (p) => {
            const address = `${str(p.host)}:${str(p.port)}`;
            losses.add(
                "Wakebird has no proxies, so these were not copied",
                PLAIN_HOST.test(address) ? address : `Proxy ${p.id}`,
            );
        },
        "Every proxy",
    );
    return family;
}

function readMonitor(
    plan: Plan,
    losses: Losses,
    family: ReturnType<typeof familyOf>,
    m: Row,
    type: string,
) {
    const name = nameOf(m);
    const skip = (reason: string) => void plan.skipped.push({ kind: "monitor", name, reason });
    const spec: MonitorSpec = { name: losses.cut(name, 100, name, "name") };
    const hostname = text(m, "hostname");
    const url = text(m, "url");
    switch (type) {
        case "http":
        case "keyword":
        case "json-query":
            spec.type = "http";
            spec.url = url;
            break;
        case "port":
            spec.url = `tcp://${hostname}:${int(m, 0, "port")}`;
            break;
        case "ping":
            spec.type = "ping";
            spec.url = hostname;
            break;
        case "dns": {
            const record = text(m, "dns_resolve_type", "dnsResolveType") || "A";
            if (!(DNS_TYPES as readonly string[]).includes(record))
                return skip(`${record} DNS records are not supported`);
            spec.type = "dns";
            spec.url = hostname;
            spec.dnsType = record as (typeof DNS_TYPES)[number];
            const server = dnsServer(losses, name, m);
            if (server) spec.dnsServer = server;
            break;
        }
        case "push":
            spec.type = "push";
            losses.add(
                "Push monitors get new push URLs. Point each job at its new address after the import",
                name,
            );
            break;
        case "websocket-upgrade":
            spec.type = "websocket";
            spec.url = url;
            break;
        default:
            return skip(
                NO_MONITOR[type]
                    ? `${NO_MONITOR[type]} monitors are not supported`
                    : `${type || "this"} monitors are not supported`,
            );
    }
    const isHttp = spec.type === "http";
    spec.description = losses.cut(text(m, "description"), 500, name, "description");
    const interval = Math.round(
        losses.fit(int(m, 60, "interval"), 20, 86_400, name, "seconds between checks"),
    );
    spec.intervalSec = interval;
    spec.retries = losses.fit(Math.round(int(m, 0, "maxretries")), 0, 10, name, "retries");
    const retryInterval = Math.round(int(m, 0, "retryInterval", "retry_interval"));
    if (retryInterval > 0)
        spec.retryIntervalSec =
            spec.retries > 0
                ? losses.fit(retryInterval, 20, 86_400, name, "seconds between retries")
                : clamp(retryInterval, 20, 86_400);
    // Uptime Kuma repeats after this many beats; ours repeats after this many minutes.
    const resend = int(m, 0, "resendInterval", "resend_interval");
    if (resend > 0)
        spec.resendMinutes = losses.fit(
            Math.ceil((resend * int(m, 60, "interval")) / 60),
            1,
            10_080,
            name,
            "minutes between reminders",
        );
    const given = toNumber(pick(m, "timeout"));
    if (given !== null && type !== "push") {
        // Uptime Kuma reads no timeout as this part of the interval.
        const seconds = given > 0 ? given : interval * 0.8;
        const timed = isHttp || type === "ping" || type === "websocket-upgrade";
        spec.timeoutMs = Math.round(
            1000 *
                (timed && given > 0
                    ? losses.fit(seconds, 1, 60, name, "seconds of timeout")
                    : clamp(seconds, 1, 60)),
        );
    }
    if (isSet(pick(m, "proxyId", "proxy_id")))
        losses.add("These monitors used a proxy. Wakebird connects to them directly", name);
    if (isSet(pick(m, "ipFamily", "ip_family")))
        losses.add("The choice between IPv4 and IPv6 was not copied", name);
    if (isSet(pick(m, "domainExpiryNotification", "domain_expiry_notification")))
        losses.add("Wakebird does not watch when a domain expires", name);
    if (type === "dns") {
        const conditions = readArray(pick(m, "conditions"));
        if (conditions === null || conditions.length > 0)
            losses.add(
                "Conditions on DNS records were not copied. Any answer counts as up, unless you set a keyword",
                name,
            );
    }
    if (
        type === "ping" &&
        (int(m, 56, "packetSize", "packet_size") !== 56 ||
            int(m, 1, "ping_count", "pingCount") > 1 ||
            int(m, 2, "ping_per_request_timeout", "pingPerRequestTimeout") !== 2)
    )
        losses.add("The packet size and the number of packets of a ping were not copied", name);
    if (type === "websocket-upgrade") {
        spec.ignoreTls = bool(pick(m, "ignoreTls", "ignore_tls"));
        const codes = readArray(pick(m, "accepted_statuscodes", "accepted_statuscodes_json"));
        const method = text(m, "authMethod", "auth_method");
        const lost = {
            headers: isSet(pick(m, "headers")),
            "sign-in": method !== "" && method !== "null",
            subprotocol: isSet(pick(m, "wsSubprotocol", "ws_subprotocol")),
            "close codes": !["", "1000", "200-299"].includes((codes ?? ["?"]).map(str).join()),
            "accepting a wrong Sec-WebSocket-Accept": isSet(
                pick(
                    m,
                    "wsIgnoreSecWebsocketAcceptHeader",
                    "ws_ignore_sec_websocket_accept_header",
                ),
            ),
        };
        for (const [what, isLost] of Object.entries(lost))
            if (isLost) losses.add("WebSocket settings that were not copied", name, what);
    }
    if (isHttp) {
        const method = text(m, "method").toUpperCase();
        spec.method = METHODS.find((x) => x === method);
        if (method && !spec.method)
            losses.add("The request method is not supported. GET is used", name);
        const body = str(pick(m, "body"));
        if (body.trim()) spec.body = losses.cut(body, 10_000, name, "request body");
        const sent = sentByKuma(losses, name, m, spec.body !== undefined);
        const headers = headerList(losses, name, pick(m, "headers"), sent);
        if (headers.length) spec.headers = headers;
        spec.ignoreTls = bool(pick(m, "ignoreTls", "ignore_tls"));
        if (int(m, 10, "maxredirects") === 0) spec.followRedirects = false;
        const accepted = acceptedCodes(losses, name, m);
        if (accepted) spec.acceptedStatus = accepted;
        if (type === "keyword") {
            const keyword = text(m, "keyword");
            const isInverted = bool(pick(m, "invertKeyword", "invert_keyword"));
            // Cut short, it would refuse more answers than before.
            if (isInverted && keyword.length > 200) losses.add(NOT_COMPARED, name, "too long");
            else {
                spec.keyword = losses.cut(keyword, 200, name, "keyword");
                spec.keywordMode = isInverted ? "exclude" : "include";
            }
        }
        if (type === "json-query") jsonQuery(losses, name, m, spec);
        httpLosses(losses, name, m, type);
        if (isSet(pick(m, "expiryNotification", "expiry_notification")) && url.startsWith("https"))
            losses.add(
                "Certificate expiry alerts come from a monitor of their own. Add a certificate monitor for each host",
                name,
            );
    }
    spec.invert = bool(pick(m, "upsideDown", "upside_down"));
    if (spec.invert && type === "push")
        losses.add("Push monitors cannot be upside down in Wakebird", name);
    const parent = family.parentOf(m);
    if (parent) spec.group = losses.cut(nameOf(parent), 60, name, "group name");
    const tags = tagsOf(losses, name, m.tags);
    if (tags.length) spec.tags = tags;
    if (readObject(m.notificationIDList) === null)
        losses.add("The list of notifications could not be read, so these alert nobody", name);
    plan.monitors.push({
        ref: `m:${m.id}`,
        spec,
        paused: isPaused(m) || family.isPausedIn(m),
        channelRefs: linkedTo(m),
    });
}

function jsonQuery(losses: Losses, name: string, m: Row, spec: MonitorSpec) {
    const path = text(m, "jsonPath", "json_path") || "$";
    if (!SIMPLE_PATH.test(path))
        losses.add(
            "The JSON query is an expression, and Wakebird reads a plain path such as data.items[0].status. Check these",
            name,
        );
    const op = text(m, "jsonPathOperator", "json_path_operator") || "==";
    const [mapped, expected] = withoutEqual(op, text(m, "expectedValue", "expected_value"));
    if (path.length > 200 || expected.length > 500)
        return losses.add(NOT_COMPARED, name, "too long");
    spec.jsonPath = path;
    spec.jsonExpected = expected;
    const known = JSON_OPS.find((x) => x === op);
    spec.jsonOp = JSON_OPS.find((x) => x === mapped) ?? "==";
    if (!known)
        losses.add(
            "The comparison of a JSON value is not supported, so a near one is used",
            name,
            ["<=", ">="].includes(op) ? `${op} became ${spec.jsonOp}` : `it became ${spec.jsonOp}`,
        );
}

export function parseKumaBackup(json: unknown): Plan {
    const data = typeof json === "string" ? safeJson(json) : json;
    if (!isObject(data) || !Array.isArray(data.monitorList))
        throw new ImportError(
            "This is not an Uptime Kuma backup: it has no monitorList. Export it from Settings > Backup.",
        );
    const plan = emptyPlan("uptime-kuma");
    const losses = new Losses(plan);
    kumaToPlan(plan, losses, {
        notifications: data.notificationList,
        monitors: data.monitorList,
        proxies: data.proxyList,
    });
    losses.report();
    warn(
        plan,
        "A backup JSON holds no status pages, maintenance or history. Upload data/kuma.db to bring those too.",
    );
    return plan;
}

const safeJson = (text: string): unknown => {
    try {
        return JSON.parse(text);
    } catch {
        throw new ImportError("That file is not valid JSON.");
    }
};

/** The value of bytes 18 and 19 of an SQLite file that is written with a second file, `kuma.db-wal`. */
const WAL = 2;
const SQLITE_MAGIC = "SQLite format 3\u0000";
export const isSqlite = (bytes: Uint8Array) =>
    new TextDecoder("latin1").decode(bytes.subarray(0, 16)) === SQLITE_MAGIC;

const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10);
const civil = (s: string) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(s);
    return m ? { y: +m[1]!, m: +m[2]!, d: +m[3]!, hh: +m[4]!, mm: +m[5]! } : null;
};

export function parseKumaDb(bytes: Uint8Array, now = Date.now()): Plan {
    if (!isSqlite(bytes)) throw new ImportError("That file is not an SQLite database (kuma.db).");
    const dir = mkdtempSync(join(tmpdir(), "wakebird-import-"));
    const path = join(dir, `${randomUUID()}.db`);
    let db: Database | undefined;
    try {
        // Uptime Kuma keeps its newest changes in a second file (WAL). Without that file SQLite may refuse to open this
        // one, unless its header says that there is none.
        const isWal = bytes[18] === WAL || bytes[19] === WAL;
        const copy = Uint8Array.from(bytes);
        if (isWal) copy.fill(1, 18, 20);
        writeFileSync(path, copy, { mode: 0o600 });
        try {
            db = new Database(path, { readonly: true });
            db.query("SELECT count(*) FROM sqlite_master").get();
        } catch {
            throw new ImportError(
                "Could not open that database. Stop Uptime Kuma, copy kuma.db again, and upload that copy.",
            );
        }
        const plan = readKumaDb(db, now);
        if (isWal)
            plan.warnings.unshift(
                "If Uptime Kuma was running when you copied this, the newest changes may be missing. Stop it and copy the file again.",
            );
        return plan;
    } finally {
        db?.close();
        rmSync(dir, { recursive: true, force: true });
    }
}

const UNREAD_DAY = "A day could not be read and was left out";
const slugFor = (p: Row) => {
    const slug = str(p.slug);
    return /^[a-z0-9][a-z0-9-]{0,62}$/.test(slug) ? slug : slugOf(str(p.title) || slug);
};

function readKumaDb(db: Database, now: number): Plan {
    const tables = new Set(
        (
            db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as {
                name: string;
            }[]
        ).map((r) => r.name),
    );
    if (!tables.has("monitor"))
        throw new ImportError("This database has no monitor table: is it Uptime Kuma's kuma.db?");
    const plan = emptyPlan("uptime-kuma");
    const losses = new Losses(plan);
    const all = (table: string, order = ""): Row[] => {
        if (!tables.has(table)) return [];
        try {
            return db.query(`SELECT * FROM "${table}" ${order}`).all() as Row[];
        } catch {
            if (table === "monitor")
                throw new ImportError("The monitors in that database could not be read.");
            losses.add("Parts of the database could not be read and were left out", table);
            return [];
        }
    };

    const monitors = all("monitor", "ORDER BY id");
    const tagRows = new Map(all("tag").map((t) => [t.id, t]));
    const tagLinks = all("monitor_tag");
    const tagsBy = Map.groupBy(tagLinks, (link) => link.monitor_id);
    const used = new Set(tagLinks.map((link) => link.tag_id));
    for (const [id, tag] of tagRows) {
        losses.next();
        if (!used.has(id))
            losses.add("Tags that no monitor uses were not copied", str(tag.name) || `Tag ${id}`);
    }
    const channelsBy = Map.groupBy(all("monitor_notification"), (link) => link.monitor_id);

    const family = kumaToPlan(plan, losses, {
        notifications: all("notification"),
        monitors: monitors.map((m) => ({
            ...m,
            tags: (tagsBy.get(m.id) ?? []).map((link) => ({
                name: tagRows.get(link.tag_id)?.name,
                color: tagRows.get(link.tag_id)?.color,
                value: link.value,
            })),
            notificationIDList: Object.fromEntries(
                (channelsBy.get(m.id) ?? []).map((link) => [String(link.notification_id), true]),
            ),
        })),
        proxies: all("proxy"),
    });
    for (const table of ["docker_host", "remote_browser"])
        for (const row of all(table)) {
            losses.next();
            losses.add(
                "Docker hosts and remote browsers were not copied",
                str(row.name) || `${table} ${row.id}`,
            );
        }

    const imported = new Set(plan.monitors.map((m) => m.ref));
    const refsWithin = family.refsWithin(imported);

    const groupsOf = Map.groupBy(all("group", "ORDER BY weight, id"), (g) => g.status_page_id);
    const linesOf = Map.groupBy(all("monitor_group", "ORDER BY weight, id"), (x) => x.group_id);
    const domainsOf = Map.groupBy(all("status_page_cname"), (d) => d.status_page_id);
    const incidents = all("incident");
    const incidentsOf = Map.groupBy(incidents, (x) => x.status_page_id);
    const pages = all("status_page", "ORDER BY id");
    eachRow(
        losses,
        "page",
        pages,
        (p) => p.title,
        (p) => {
            const slug = str(p.slug);
            const title = str(p.title).trim() || slug || "Status";
            if (pick(p, "published") !== undefined && !bool(p.published)) {
                plan.skipped.push({ kind: "page", name: title, reason: NOT_PUBLISHED });
                return;
            }
            const lose = (kind: string, detail?: string) => losses.add(kind, title, detail);
            if (slugFor(p) !== slug) lose("The address of the status page had to change");
            const names = (domainsOf.get(p.id) ?? []).map((d) => str(d.domain)).filter(Boolean);
            if (names.length > 1)
                lose(
                    "A status page has one domain. These were left out",
                    names.slice(1).join(", "),
                );
            if (isSet(p.icon, ["/icon.svg"]))
                lose("The logo was not copied. Set its address on the status page");
            if (isSet(p.password))
                lose("The password was not copied, so the page is open to anyone");
            const settings = {
                "showing tags": isSet(p.show_tags),
                "showing certificate expiry": isSet(p.show_certificate_expiry),
                "showing only the last heartbeat": isSet(p.show_only_last_heartbeat),
                "hiding “Powered by”":
                    pick(p, "show_powered_by") !== undefined && !bool(p.show_powered_by),
                analytics: isSet(pick(p, "analytics_id", "google_analytics_tag_id")),
                "refresh interval": isSet(p.auto_refresh_interval, [300]),
                "RSS title": isSet(p.rss_title),
            };
            for (const [what, isLost] of Object.entries(settings))
                if (isLost) lose("Status page settings that were not copied", what);
            const posts = incidentsOf.get(p.id)?.length ?? 0;
            if (posts > 0) lose("Incidents posted on a status page were not copied", String(posts));

            const pageGroups = (groupsOf.get(p.id) ?? []).flatMap((g) => {
                const name = str(g.name).trim() || "Services";
                if (pick(g, "public") !== undefined && !bool(g.public)) {
                    lose("Groups that are not public were left off the page", name);
                    return [];
                }
                const shown = linesOf.get(g.id) ?? [];
                for (const x of shown) {
                    // Its monitors were not public one by one, so they are not made so here.
                    if (family.isGroup(x.monitor_id))
                        lose(
                            "A group of monitors cannot be one line on a status page. Add its monitors yourself",
                            family.nameOf(x.monitor_id),
                        );
                    if (isSet(x.send_url) || isSet(x.custom_url))
                        lose(
                            "Links from a status page to its monitors were not copied",
                            family.nameOf(x.monitor_id),
                        );
                }
                const refs = new Set(shown.map((x) => `m:${x.monitor_id}`));
                const monitorRefs = [...refs].filter((ref) => imported.has(ref));
                if (monitorRefs.length === 0) {
                    lose("Groups with no imported monitor were left off the page", name);
                    return [];
                }
                return [{ name: losses.cut(name, 100, title, "group name"), monitorRefs }];
            });
            plan.statusPages.push({
                ref: `p:${p.id}`,
                title: losses.cut(title, 120, title, "title"),
                slug: slugFor(p),
                description: losses.cut(str(p.description), 1000, title, "description"),
                theme:
                    (["light", "dark"] as const).find((x) => x === str(p.theme)) ??
                    ("auto" as const),
                footer: losses.cut(str(p.footer_text), 500, title, "footer"),
                customCss: losses.css(str(p.custom_css), title),
                noindex:
                    pick(p, "search_engine_index") !== undefined && !bool(p.search_engine_index),
                domain: names[0],
                groups: pageGroups,
            });
        },
    );
    const pageIds = new Set(pages.map((p) => p.id));
    for (const x of incidents) {
        losses.next();
        if (!pageIds.has(x.status_page_id))
            losses.add(
                "Incidents posted on a status page were not copied",
                str(x.title) || `Incident ${x.id}`,
            );
    }

    // The settings hold secrets too, so only this one is read.
    const saved = all("setting").find((s) => s.key === "serverTimezone");
    const serverZone = str(saved?.value).replace(/^"(.*)"$/, "$1");
    const monitorsOf = Map.groupBy(all("monitor_maintenance"), (x) => x.maintenance_id);
    const pagesOf = Map.groupBy(all("maintenance_status_page"), (x) => x.maintenance_id);
    eachRow(
        losses,
        "window",
        all("maintenance", "ORDER BY id"),
        (w) => w.title,
        (w) => {
            const name = str(w.title).trim() || `Maintenance ${w.id}`;
            const skip = (reason: string) =>
                void plan.skipped.push({ kind: "window", name, reason });
            const strategy = str(w.strategy);
            const wanted = str(w.timezone);
            const zone = wanted === "" || wanted === "SAME_AS_SERVER" ? serverZone : wanted;
            const tz = validTimezone(zone) ? zone : "UTC";
            const monitorRefs = new Set<string>();
            for (const id of new Set((monitorsOf.get(w.id) ?? []).map((x) => x.monitor_id)))
                if (monitorRefs.size <= MAX_IN_WINDOW)
                    for (const ref of refsWithin(id)) monitorRefs.add(ref);
            const startT = /^(\d{1,2}):(\d{2})/.exec(str(w.start_time));
            const endT = /^(\d{1,2}):(\d{2})/.exec(str(w.end_time));
            const duration = (() => {
                if (!startT || !endT) return Math.round((toNumber(w.duration) ?? 3600) / 60);
                const d = +endT[1]! * 60 + +endT[2]! - (+startT[1]! * 60 + +startT[2]!);
                return d > 0 ? d : d + 1440;
            })();
            const timing = {
                startTime: startT ? `${startT[1]!.padStart(2, "0")}:${startT[2]}` : "00:00",
                durationMin: clamp(duration, 1, 10_080),
                timezone: tz,
                activeFrom: civil(str(w.start_date)) ? str(w.start_date).slice(0, 10) : undefined,
                activeUntil: civil(str(w.end_date)) ? str(w.end_date).slice(0, 10) : undefined,
            };
            const window = ((): Omit<PlanWindow, "title" | "active" | "monitorRefs"> | string => {
                switch (strategy) {
                    case "manual":
                        return { kind: "manual" };
                    case "single": {
                        const a = civil(str(w.start_date));
                        const b = civil(str(w.end_date));
                        if (!a || !b) return "it has no start or end date";
                        return {
                            kind: "once",
                            startsAt: zonedToUtc({ y: a.y, m: a.m, d: a.d }, a.hh, a.mm, tz),
                            endsAt: zonedToUtc({ y: b.y, m: b.m, d: b.d }, b.hh, b.mm, tz),
                        };
                    }
                    case "recurring-interval":
                        return int(w, 1, "interval_day") === 1
                            ? { ...timing, kind: "daily" }
                            : "repeating every several days is not supported";
                    case "recurring-weekday": {
                        const listed = readArray(w.weekdays)?.map(toNumber);
                        if (!listed) return "its weekdays could not be read";
                        const weekdays = listed
                            .filter((d) => d !== null && Number.isInteger(d) && d >= 0 && d <= 7)
                            .map((d) => d! % 7);
                        if (weekdays.length < listed.length) losses.add(UNREAD_DAY, name);
                        if (weekdays.length === 0) return "it has no weekdays";
                        return { ...timing, kind: "weekly", weekdays };
                    }
                    case "recurring-day-of-month": {
                        const days = readArray(w.days_of_month);
                        if (!days) return "its days of the month could not be read";
                        const isLast = (d: unknown) => str(d).startsWith("lastDay");
                        const monthDays = days.filter(
                            (d): d is number =>
                                typeof d === "number" && Number.isInteger(d) && d >= 1 && d <= 31,
                        );
                        if (monthDays.length === 0)
                            return days.some(isLast)
                                ? "it repeats on the last day of the month only"
                                : "it has no days of the month";
                        if (days.some((d) => typeof d === "number" && !monthDays.includes(d)))
                            losses.add(UNREAD_DAY, name);
                        if (days.some(isLast))
                            losses.add(
                                "Maintenance on the last day of the month was not copied, only on the numbered days",
                                name,
                            );
                        if (monthDays.some((d) => d > 28))
                            losses.add(
                                "In a month without the day, maintenance runs on its last day. Uptime Kuma skips that month",
                                name,
                            );
                        return { ...timing, kind: "monthly", monthDays };
                    }
                    default:
                        return `${strategy || "this"} maintenance is not supported`;
                }
            })();
            if (typeof window === "string") return skip(bool(w.active) ? window : SWITCHED_OFF);
            // One of them may still be refused, and then the others that were not collected would be lost.
            if (monitorRefs.size > MAX_IN_WINDOW) return skip("it has more than 100 monitors");
            if (monitorRefs.size === 0) return skip("none of its monitors can be imported");
            if (tz !== zone && strategy !== "manual")
                losses.add(
                    "The time zone of the server is not in the file, or is not a known one, so the times were read as UTC. Check these windows",
                    name,
                );
            if (str(w.description).trim())
                losses.add("The description of a maintenance window was not copied", name);
            plan.maintenance.push({
                title: losses.cut(name, 200, name, "title"),
                active: bool(w.active),
                monitorRefs: [...monitorRefs],
                shownOn: [
                    ...new Set((pagesOf.get(w.id) ?? []).map((x) => `p:${x.status_page_id}`)),
                ],
                ...window,
            });
        },
    );

    // v2 keeps a daily table, v1 only heartbeats.
    const since = dayOf(now - HISTORY_DAYS * DAY_MS);
    const known = new Set(plan.monitors.map((m) => m.ref));
    const add = (monitorId: unknown, day: string, total: number, up: number, lat: number) => {
        const ref = `m:${monitorId}`;
        if (known.has(ref) && total > 0)
            plan.history.push({
                monitorRef: ref,
                day,
                total,
                up,
                latencySum: Math.max(0, Math.round(lat)),
            });
    };
    let isUnread = false;
    const days = (sql: string): Row[] => {
        try {
            return db.query(sql).all(since) as Row[];
        } catch {
            isUnread = true;
            warn(plan, "Some of the history could not be read and was left out.");
            return [];
        }
    };
    const daily = tables.has("stat_daily")
        ? days(
              "SELECT monitor_id, date(timestamp, 'unixepoch') AS day, up, down, ping FROM stat_daily WHERE date(timestamp, 'unixepoch') >= ?",
          )
        : [];
    if (daily.length > 0)
        for (const r of daily)
            add(
                r.monitor_id,
                r.day,
                (r.up ?? 0) + (r.down ?? 0),
                r.up ?? 0,
                (r.ping ?? 0) * (r.up ?? 0),
            );
    else if (tables.has("heartbeat"))
        for (const r of days(
            `SELECT monitor_id, substr(time, 1, 10) AS day,
                    sum(CASE WHEN status IN (0, 1) THEN 1 ELSE 0 END) AS total,
                    sum(CASE WHEN status = 1 THEN 1 ELSE 0 END) AS up,
                    sum(CASE WHEN status = 1 AND ping IS NOT NULL THEN ping ELSE 0 END) AS lat
                 FROM heartbeat WHERE time >= ? GROUP BY monitor_id, day`,
        ))
            add(r.monitor_id, r.day, r.total, r.up, r.lat);
    if (!isUnread && plan.history.length === 0 && plan.monitors.length > 0)
        warn(
            plan,
            "This database has no heartbeats from the last 90 days, so no history was carried over.",
        );
    losses.report();
    warn(
        plan,
        "A kuma.db also holds things that never come along: single heartbeats, history older than 90 days, the Uptime Kuma login and its two-factor sign-in, API keys and general settings.",
    );
    return plan;
}
