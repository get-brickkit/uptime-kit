import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChannelConfig, ChannelKind } from "../web/shared/channel-kinds";
import { APPRISE_URL } from "./channels";
import {
    ImportError,
    bool,
    clamp,
    emptyPlan,
    headerList,
    isObject,
    objectOf,
    str,
    tagColor,
    toNumber,
    warn,
    type Plan,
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
            const headers = Object.entries(objectOf(config.webhookAdditionalHeaders))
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
                ...(s("ntfyaccesstoken") ? { token: s("ntfyaccesstoken") } : {}),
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

interface KumaTag {
    name: string;
    color: string;
    value?: string;
}
interface KumaData {
    notifications: { id: unknown; name: string; config: Row }[];
    monitors: (Row & { tags?: KumaTag[]; notificationIDList?: Record<string, unknown> })[];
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

function kumaToPlan(plan: Plan, data: KumaData) {
    for (const n of data.notifications) {
        const made = kumaChannel(n.config);
        if (typeof made === "string") {
            plan.skipped.push({ kind: "channel", name: n.name, reason: made });
            continue;
        }
        if (n.config.type === "smtp")
            warn(
                plan,
                "Email alerts keep only the recipient: Wakebird sends mail from its own server, so the SMTP settings were not copied.",
            );
        if (str(n.config.type).toLowerCase() === "webhook" && n.config.webhookCustomBody)
            warn(
                plan,
                `${n.name}: the custom webhook body was not copied. Set a body template on the channel if you need one.`,
            );
        if (made.kind === "apprise" && str(n.config.title))
            warn(
                plan,
                `${n.name}: the custom title was not copied. Wakebird titles its own alerts.`,
            );
        // An apprise:// query key that starts with + is a header for the Apprise server.
        if (made.kind === "apprise" && /[?&](\+|%2B)/i.test(str(n.config.appriseURL)))
            warn(plan, `${n.name}: the custom headers in its URL were not copied.`);
        plan.channels.push({
            ref: `n:${n.id}`,
            name: n.name.slice(0, 100) || "Notification",
            sendOnRecovery: true,
            ...made,
        });
    }
    const groupNames = new Map(
        data.monitors.filter((m) => m.type === "group").map((m) => [String(m.id), str(m.name)]),
    );
    let certAlerts = 0;
    for (const m of data.monitors) {
        const name = text(m, "name") || `Monitor ${m.id}`;
        const type = text(m, "type");
        const skip = (reason: string) => plan.skipped.push({ kind: "monitor", name, reason });
        if (type === "group") continue;
        const spec: MonitorSpec = { name, description: text(m, "description").slice(0, 500) };
        const hostname = text(m, "hostname");
        const url = text(m, "url");
        const port = int(m, 0, "port");
        switch (type) {
            case "http":
            case "keyword":
            case "json-query":
                spec.type = "http";
                spec.url = url;
                break;
            case "port":
                spec.url = `tcp://${hostname}:${port}`;
                break;
            case "ping":
                spec.type = "ping";
                spec.url = hostname;
                break;
            case "dns": {
                const record = text(m, "dns_resolve_type", "dnsResolveType") || "A";
                if (!(DNS_TYPES as readonly string[]).includes(record))
                    return void skip(`${record} DNS records are not supported`);
                spec.type = "dns";
                spec.url = hostname;
                spec.dnsType = record as (typeof DNS_TYPES)[number];
                const server = text(m, "dns_resolve_server", "dnsResolveServer");
                if (/^[\d.]+$|:/.test(server)) spec.dnsServer = server;
                break;
            }
            case "push":
                spec.type = "push";
                break;
            case "websocket-upgrade":
                spec.type = "websocket";
                spec.url = url;
                break;
            default:
                skip(
                    NO_MONITOR[type]
                        ? `${NO_MONITOR[type]} monitors are not supported`
                        : `${type || "this"} monitors are not supported`,
                );
                continue;
        }
        const interval = clamp(int(m, 60, "interval"), 20, 86_400);
        spec.intervalSec = interval;
        spec.retries = clamp(int(m, 0, "maxretries"), 0, 10);
        const retryInterval = int(m, 0, "retryInterval", "retry_interval");
        if (retryInterval > 0) spec.retryIntervalSec = clamp(retryInterval, 20, 86_400);
        // Uptime Kuma repeats after this many beats; ours repeats after this many minutes.
        const resend = int(m, 0, "resendInterval", "resend_interval");
        if (resend > 0) spec.resendMinutes = clamp(Math.ceil((resend * interval) / 60), 1, 10_080);
        const timeout = toNumber(pick(m, "timeout"));
        if (timeout) spec.timeoutMs = clamp(Math.round(timeout * 1000), 1000, 60_000);
        if (spec.type === "http" || type === "keyword" || type === "json-query") {
            spec.method = (["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"] as const).find(
                (x) => x === text(m, "method").toUpperCase(),
            );
            const body = str(pick(m, "body"));
            if (body) spec.body = body.slice(0, 10_000);
            const headers = headerList(plan, name, pick(m, "headers"));
            const user = text(m, "basic_auth_user", "basicAuthUser");
            if (user && text(m, "auth_method", "authMethod") === "basic")
                headers.push({
                    name: "Authorization",
                    value: `Basic ${Buffer.from(`${user}:${str(pick(m, "basic_auth_pass", "basicAuthPass"))}`).toString("base64")}`,
                });
            if (headers.length) spec.headers = headers;
            spec.ignoreTls = bool(pick(m, "ignoreTls", "ignore_tls"));
            if (int(m, 10, "maxredirects") === 0) spec.followRedirects = false;
            const codes = pick(m, "accepted_statuscodes", "accepted_statuscodes_json");
            const list = Array.isArray(codes)
                ? codes
                : (JSON.parse(str(codes) || "[]") as unknown[]);
            const accepted = list.map(str).filter((c) => /^\d{3}(-\d{3})?$/.test(c));
            if (accepted.length) spec.acceptedStatus = accepted.join(",");
            if (type === "keyword") {
                spec.keyword = text(m, "keyword").slice(0, 200);
                spec.keywordMode = bool(pick(m, "invertKeyword", "invert_keyword"))
                    ? "exclude"
                    : "include";
            }
            if (type === "json-query") {
                spec.jsonPath = text(m, "jsonPath", "json_path").slice(0, 200);
                spec.jsonExpected = text(m, "expectedValue", "expected_value").slice(0, 500);
                const op = text(m, "jsonPathOperator", "json_path_operator") || "==";
                const known = (JSON_OPS as readonly string[]).includes(op);
                spec.jsonOp = (known ? op : op === "<=" ? "<" : op === ">=" ? ">" : "==") as never;
                if (!known)
                    warn(
                        plan,
                        `${name}: the "${op}" comparison was approximated as "${spec.jsonOp}".`,
                    );
            }
            if (
                bool(pick(m, "expiryNotification", "expiry_notification")) &&
                url.startsWith("https")
            )
                certAlerts++;
        }
        spec.invert = bool(pick(m, "upsideDown", "upside_down"));
        const parent = pick(m, "parent");
        if (parent != null && groupNames.has(String(parent)))
            spec.group = groupNames.get(String(parent))!.slice(0, 60);
        const tags = (m.tags ?? []).slice(0, 10).map((t) => ({
            name: (t.value ? `${t.name}:${t.value}` : t.name).slice(0, 30),
            color: tagColor(t.color),
        }));
        if (tags.length) spec.tags = tags;
        plan.monitors.push({
            ref: `m:${m.id}`,
            spec,
            paused: pick(m, "active") !== undefined && !bool(pick(m, "active")),
            channelRefs: Object.entries(m.notificationIDList ?? {})
                .filter(([, on]) => on)
                .map(([id]) => `n:${id}`),
        });
    }
    if (certAlerts > 0)
        warn(
            plan,
            `${certAlerts} monitor(s) had certificate expiry alerts. Add a certificate monitor for each host to get them.`,
        );
}

export function parseKumaBackup(json: unknown): Plan {
    const data = typeof json === "string" ? safeJson(json) : json;
    if (!isObject(data) || !Array.isArray(data.monitorList))
        throw new ImportError(
            "This is not an Uptime Kuma backup: it has no monitorList. Export it from Settings > Backup.",
        );
    const plan = emptyPlan("uptime-kuma");
    kumaToPlan(plan, {
        notifications: ((data.notificationList ?? []) as Row[]).map((n) => ({
            id: n.id,
            name: str(n.name),
            config: objectOf(n.config),
        })),
        monitors: data.monitorList,
    });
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
        writeFileSync(path, bytes, { mode: 0o600 });
        try {
            db = new Database(path, { readonly: true });
            db.query("SELECT count(*) FROM sqlite_master").get();
        } catch {
            throw new ImportError(
                "Could not open that database. If Uptime Kuma is running in WAL mode, stop it (or copy kuma.db-wal too) and export again.",
            );
        }
        return readKumaDb(db, now);
    } finally {
        db?.close();
        rmSync(dir, { recursive: true, force: true });
    }
}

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
    const all = (table: string, order = ""): Row[] =>
        tables.has(table) ? (db.query(`SELECT * FROM "${table}" ${order}`).all() as Row[]) : [];
    const plan = emptyPlan("uptime-kuma");

    const tagNames = new Map(all("tag").map((t) => [t.id, t]));
    const tagsOf = new Map<unknown, KumaTag[]>();
    for (const mt of all("monitor_tag")) {
        const tag = tagNames.get(mt.tag_id);
        if (tag)
            tagsOf.set(mt.monitor_id, [
                ...(tagsOf.get(mt.monitor_id) ?? []),
                { name: str(tag.name), color: str(tag.color), value: str(mt.value) },
            ]);
    }
    const linked = new Map<unknown, Record<string, boolean>>();
    for (const mn of all("monitor_notification"))
        linked.set(mn.monitor_id, {
            ...linked.get(mn.monitor_id),
            [String(mn.notification_id)]: true,
        });

    kumaToPlan(plan, {
        notifications: all("notification").map((n) => ({
            id: n.id,
            name: str(n.name),
            config: objectOf(n.config),
        })),
        monitors: all("monitor", "ORDER BY id").map((m) => ({
            ...m,
            tags: tagsOf.get(m.id) ?? [],
            notificationIDList: linked.get(m.id) ?? {},
        })),
    });

    const monitorRef = (id: unknown) => plan.monitors.find((m) => m.ref === `m:${id}`)?.ref;

    const groups = all("group", "ORDER BY weight, id");
    const inGroup = all("monitor_group", "ORDER BY weight, id");
    const domains = all("status_page_cname");
    for (const p of all("status_page", "ORDER BY id")) {
        const slug = str(p.slug);
        const page = {
            title: str(p.title).slice(0, 120) || slug || "Status",
            slug: /^[a-z0-9][a-z0-9-]{0,62}$/.test(slug) ? slug : slugOf(str(p.title) || slug),
            description: str(p.description).slice(0, 1000),
            theme:
                (["light", "dark"] as const).find((x) => x === str(p.theme)) ?? ("auto" as const),
            footer: str(p.footer_text).slice(0, 500),
            customCss: str(p.custom_css).slice(0, 10_240),
            noindex: pick(p, "search_engine_index") !== undefined && !bool(p.search_engine_index),
            domain: str(domains.find((d) => d.status_page_id === p.id)?.domain) || undefined,
            groups: groups
                .filter((g) => g.status_page_id === p.id)
                .map((g) => ({
                    name: str(g.name).slice(0, 100) || "Services",
                    monitorRefs: inGroup
                        .filter((x) => x.group_id === g.id)
                        .map((x) => monitorRef(x.monitor_id))
                        .filter((r): r is string => r !== undefined),
                }))
                .filter((g) => g.monitorRefs.length > 0),
        };
        plan.statusPages.push(page);
    }

    const forWindow = all("monitor_maintenance");
    for (const w of all("maintenance", "ORDER BY id")) {
        const title = str(w.title).slice(0, 200) || `Maintenance ${w.id}`;
        const skip = (reason: string) => plan.skipped.push({ kind: "window", name: title, reason });
        const strategy = str(w.strategy);
        const tz = validTimezone(str(w.timezone)) ? str(w.timezone) : "UTC";
        const monitorRefs = forWindow
            .filter((x) => x.maintenance_id === w.id)
            .map((x) => monitorRef(x.monitor_id))
            .filter((r): r is string => r !== undefined);
        const base = { title, active: bool(w.active), monitorRefs };
        const startT = /^(\d{1,2}):(\d{2})/.exec(str(w.start_time));
        const endT = /^(\d{1,2}):(\d{2})/.exec(str(w.end_time));
        const duration = (() => {
            if (!startT || !endT) return toNumber(w.duration) ?? 60;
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
        if (strategy === "manual") plan.maintenance.push({ ...base, kind: "manual" });
        else if (strategy === "single") {
            const a = civil(str(w.start_date));
            const b = civil(str(w.end_date));
            if (!a || !b) skip("it has no start or end date");
            else
                plan.maintenance.push({
                    ...base,
                    kind: "once",
                    startsAt: zonedToUtc({ y: a.y, m: a.m, d: a.d }, a.hh, a.mm, tz),
                    endsAt: zonedToUtc({ y: b.y, m: b.m, d: b.d }, b.hh, b.mm, tz),
                });
        } else if (strategy === "recurring-interval") {
            if (int(w, 1, "interval_day") !== 1)
                skip("repeating every several days is not supported");
            else plan.maintenance.push({ ...base, ...timing, kind: "daily" });
        } else if (strategy === "recurring-weekday") {
            const days = (JSON.parse(str(w.weekdays) || "[]") as number[]).map((d) => d % 7);
            plan.maintenance.push({ ...base, ...timing, kind: "weekly", weekdays: days });
        } else if (strategy === "recurring-day-of-month") {
            const days = (JSON.parse(str(w.days_of_month) || "[]") as unknown[]).filter(
                (d): d is number => typeof d === "number",
            );
            if (days.length === 0) skip("it repeats on the last day of the month only");
            else plan.maintenance.push({ ...base, ...timing, kind: "monthly", monthDays: days });
        } else skip(`${strategy || "this"} maintenance is not supported`);
    }

    // History: v2 keeps a daily table, v1 only heartbeats.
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
    const daily = tables.has("stat_daily")
        ? (db
              .query(
                  "SELECT monitor_id, date(timestamp, 'unixepoch') AS day, up, down, ping FROM stat_daily WHERE date(timestamp, 'unixepoch') >= ?",
              )
              .all(since) as Row[])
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
        for (const r of db
            .query(
                `SELECT monitor_id, substr(time, 1, 10) AS day,
                    sum(CASE WHEN status IN (0, 1) THEN 1 ELSE 0 END) AS total,
                    sum(CASE WHEN status = 1 THEN 1 ELSE 0 END) AS up,
                    sum(CASE WHEN status = 1 AND ping IS NOT NULL THEN ping ELSE 0 END) AS lat
                 FROM heartbeat WHERE time >= ? GROUP BY monitor_id, day`,
            )
            .all(since) as Row[])
            add(r.monitor_id, r.day, r.total, r.up, r.lat);
    if (plan.history.length === 0 && plan.monitors.length > 0)
        warn(
            plan,
            "This database has no heartbeats from the last 90 days, so no history was carried over.",
        );
    return plan;
}
