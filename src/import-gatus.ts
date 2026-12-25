import { isIP } from "node:net";
import type { ChannelConfig, ChannelKind } from "../web/shared/channel-kinds";
import {
    ImportError,
    Losses,
    SWITCHED_OFF,
    bool,
    durationSec,
    eachRow,
    emptyPlan,
    headerList,
    isObject,
    readObject,
    str,
    toNumber,
    withoutEqual,
    type Plan,
    type PlanChannel,
} from "./import-plan";
import { MAX_PATTERN } from "./regex";
import { DNS_TYPES, JSON_OPS } from "./schema";
import type { MonitorSpec } from "./writes";

type Obj = Record<string, any>;
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

const CONDITION = /^(.+?)\s+(==|!=|<=|>=|<|>)\s+(.+)$/;
/** Far more than any real one. A pattern takes very long on a text made for it. */
const MAX_CONDITION = 5000;
const ENV = /\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/;

const template = (body: string) =>
    body
        .replaceAll("[ENDPOINT_NAME]", "{{monitor.name}}")
        .replaceAll("[ENDPOINT_GROUP]", "")
        .replaceAll("[ENDPOINT_URL]", "{{monitor.url}}")
        .replaceAll("[ALERT_TRIGGERED_OR_RESOLVED]", "{{status}}")
        .replaceAll("[ALERT_DESCRIPTION]", "{{message}}")
        .replaceAll("[RESULT_ERRORS]", "{{message}}");

const unwrap = (v: string) => v.trim().replace(/^"(.*)"$/s, "$1");
const inner = (v: string, fn: string) => {
    const m = new RegExp(`^${fn}\\((.*)\\)$`, "s").exec(v.trim());
    return m ? m[1]! : null;
};

/** `read` collects the settings that were looked at: what is left over was not copied. */
function provider(
    type: string,
    c: Obj,
    read: Set<string>,
): { kind: ChannelKind; config: ChannelConfig } | string {
    const get = (name: string) => {
        read.add(name);
        return str(c[name]).trim();
    };
    const need = (kind: ChannelKind, values: Record<string, string>) => {
        const lacking = Object.entries(values).find(([, v]) => v === "");
        return lacking
            ? `alerting.${type} has no value for ${lacking[0]}`
            : { kind, config: values };
    };
    switch (type) {
        case "slack":
            return need("slack", { url: get("webhook-url") });
        case "discord":
            return need("discord", { url: get("webhook-url") });
        case "teams":
        case "teams-workflows":
            return need("teams", { url: get("webhook-url") });
        case "googlechat":
            return need("google_chat", { url: get("webhook-url") });
        case "mattermost":
            return need("mattermost", { url: get("webhook-url") });
        case "email":
            return need("email", { email: get("to").split(/[,;\s]+/)[0] ?? "" });
        case "telegram":
            return need("telegram", { botToken: get("token"), chatId: get("id") });
        case "pagerduty":
            return need("pagerduty", { routingKey: get("integration-key") });
        case "pushover":
            return need("pushover", {
                userKey: get("user-key"),
                appToken: get("application-token"),
                ...(get("priority") ? { priority: get("priority") } : {}),
            });
        case "ntfy":
            return need("ntfy", {
                server: get("url") || "https://ntfy.sh",
                topic: get("topic"),
                ...(get("token") ? { token: get("token") } : {}),
                ...(get("priority") ? { priority: get("priority") } : {}),
            });
        case "gotify":
            return need("gotify", {
                server: get("server-url"),
                appToken: get("token"),
                ...(get("priority") ? { priority: get("priority") } : {}),
            });
        case "matrix":
            return need("matrix", {
                homeserver: get("server-url") || "https://matrix-client.matrix.org",
                roomId: get("internal-room-id"),
                accessToken: get("access-token"),
            });
        case "opsgenie":
            return need("opsgenie", { apiKey: get("api-key") });
        case "custom": {
            read.add("headers");
            const headers = Object.entries(readObject(c.headers) ?? {})
                .map(([k, v]) => `${k}: ${str(v)}`)
                .join("\n");
            const body = get("body");
            return need("webhook", {
                url: get("url"),
                ...(headers ? { headers } : {}),
                ...(body ? { bodyTemplate: template(body) } : {}),
            });
        }
        default:
            return `${type} alerts are not supported`;
    }
}

const DROPPED = "Conditions that Wakebird cannot check were dropped";
const CHANGED = "Conditions were replaced with a near one. Check these";
/** What a condition compares may be a secret, so only the part that names the value is ever shown. */
const subject = (raw: unknown, index: number) =>
    /^(\w+\()?\[[A-Z_]+\][\w.[\]-]*\)?(?=\s|$)/.exec(str(raw).slice(0, 200).trim())?.[0] ??
    `condition ${index + 1}`;

function acceptedStatus(
    losses: Losses,
    name: string,
    rules: [string, string][],
): string | undefined {
    const tests: ((code: number) => boolean)[] = [];
    for (const [op, right] of rules) {
        const values = (inner(right, "any") ?? right).split(",").map((v) => Number(unwrap(v)));
        const n = values[0]!;
        // The others alone could count an answer as up that this one refused.
        if (values.some((v) => !Number.isInteger(v))) {
            losses.add(DROPPED, name, "[STATUS]");
            return undefined;
        }
        const listed = new Set(values);
        if (op === "==") tests.push((code) => listed.has(code));
        else if (op === "!=") tests.push((code) => !listed.has(code));
        else if (op === "<") tests.push((code) => code < n);
        else if (op === "<=") tests.push((code) => code <= n);
        else if (op === ">") tests.push((code) => code > n);
        else tests.push((code) => code >= n);
    }
    if (tests.length === 0) return undefined;
    const ranges: [number, number][] = [];
    for (let code = 100; code <= 599; code++) {
        if (!tests.every((passes) => passes(code))) continue;
        const last = ranges.at(-1);
        if (last?.[1] === code - 1) last[1] = code;
        else ranges.push([code, code]);
    }
    if (ranges.length === 0) {
        losses.add(DROPPED, name, "[STATUS]");
        return undefined;
    }
    return ranges.map(([lo, hi]) => (lo === hi ? `${lo}` : `${lo}-${hi}`)).join(",");
}

const REGEX_CHARS = /[.+?^${}()|[\]\\]/g;
const patToRegex = (pat: string) =>
    `^${pat
        .split("*")
        .map((p) => p.replace(REGEX_CHARS, "\\$&"))
        .join(".*")}$`;

function conditions(losses: Losses, name: string, spec: MonitorSpec, list: unknown[]) {
    const status: [string, string][] = [];
    let certDays: number | null = null;
    const isHttp = spec.type === "http";
    for (const [i, raw] of list.entries()) {
        const what = subject(raw, i);
        const drop = () => losses.add(DROPPED, name, what);
        const change = () => losses.add(CHANGED, name, what);
        const m = str(raw).length > MAX_CONDITION ? null : CONDITION.exec(str(raw).trim());
        if (!m) {
            drop();
            continue;
        }
        const [, left, op, right] = m as unknown as [string, string, string, string];
        const key = left.toUpperCase();
        if (key === "[STATUS]" && isHttp) status.push([op, right]);
        else if (key === "[RESPONSE_TIME]") {
            const secs = durationSec(unwrap(right));
            const value = /^\d+$/.test(unwrap(right))
                ? Number(unwrap(right))
                : secs === null
                  ? null
                  : secs * 1000;
            if (value !== null && (op === "<" || op === "<=") && spec.type !== "cert")
                spec.maxResponseMs = losses.fit(
                    Math.round(value),
                    0,
                    60_000,
                    name,
                    "milliseconds to answer",
                );
            else drop();
        } else if (key === "[CERTIFICATE_EXPIRATION]") {
            const secs = durationSec(unwrap(right));
            const watched = spec.type === "cert" || /^https:/i.test(spec.url ?? "");
            if (secs !== null && (op === ">" || op === ">=") && watched)
                certDays = losses.fit(
                    Math.ceil(secs / 86_400),
                    1,
                    365,
                    name,
                    "days before a certificate expires",
                );
            else drop();
        } else if (key === "[CONNECTED]" || key === "[DNS_RCODE]") {
            if (!(op === "==" && ["true", "NOERROR"].includes(unwrap(right)))) drop();
        } else if (key === "[BODY]" && (isHttp || spec.type === "dns")) {
            const pat = inner(right, "pat");
            const isMatch = op === "==" || op === "!=";
            if (!isMatch || inner(right, "any") !== null || spec.keyword !== undefined) {
                drop();
                continue;
            }
            const core = pat?.replace(/^\*+|\*+$/g, "") ?? unwrap(right);
            const parts = pat === null ? [core] : core.split("*");
            const longest = parts.toSorted((a, b) => b.length - a.length)[0]!;
            // Text that must be absent may not get looser: it would refuse more answers than before.
            const isLoose = pat !== null && pat.startsWith("*") && pat.endsWith("*");
            if (
                longest === "" ||
                (op === "!=" && (parts.length > 1 || !isLoose || longest.length > 200))
            ) {
                drop();
                continue;
            }
            if (parts.length > 1 || (!isLoose && (pat !== null || spec.type !== "dns"))) change();
            // Gatus writes these records with a dot at the end, and the resolver here without it.
            const isName = spec.type === "dns" && /^(NS|CNAME|MX)$/.test(spec.dnsType ?? "");
            const word = isName ? longest.replace(/\.$/, "") : longest;
            spec.keyword = losses.cut(word, 200, name, "keyword");
            spec.keywordMode = op === "==" ? "include" : "exclude";
        } else if (/^\[BODY\][.[]/i.test(left) && isHttp) {
            const path = left.slice("[BODY]".length).replace(/^\./, "");
            const any = inner(right, "any");
            const pat = inner(right, "pat");
            const pattern =
                any !== null
                    ? `^(${any
                          .split(",")
                          .map((v) => unwrap(v).replace(REGEX_CHARS, "\\$&"))
                          .join("|")})$`
                    : pat !== null
                      ? patToRegex(pat)
                      : null;
            // Neither the opposite of a pattern nor a pattern without its end says what was meant.
            const [mapped, expected] = withoutEqual(op, unwrap(right));
            const jsonOp = JSON_OPS.find((x) => x === mapped);
            const unusable =
                pattern !== null
                    ? op !== "==" || pattern.length > MAX_PATTERN
                    : !jsonOp ||
                      expected.length > 500 ||
                      /^\[[A-Z_]+\]/i.test(expected) ||
                      (["<", ">"].includes(jsonOp) && toNumber(expected) === null);
            if (spec.jsonPath !== undefined || unusable || path.length > 200) {
                drop();
                continue;
            }
            spec.jsonPath = path;
            if (pattern !== null) {
                spec.jsonOp = "regex";
                spec.jsonExpected = pattern;
            } else {
                spec.jsonOp = jsonOp;
                spec.jsonExpected = expected;
                // Gatus passes != when the value is not there at all, and the check here does not.
                if (mapped !== op || op === "!=") change();
            }
        } else drop();
    }
    if (isHttp) {
        // Without a condition on it, Gatus takes any status. After one that was dropped, the usual codes are safer.
        const accepted =
            status.length > 0
                ? acceptedStatus(losses, name, status)
                : list.some((c) => /\[STATUS\]/i.test(str(c)))
                  ? undefined
                  : "100-599";
        if (accepted) spec.acceptedStatus = accepted;
    }
    return { certDays };
}

/** What is read here. Everything else in the file is for the Gatus server itself. */
const READ_KEYS = ["endpoints", "external-endpoints", "suites", "alerting", "maintenance"];
const COPIED_CLIENT = ["timeout", "insecure", "ignore-redirect"];

function endpointLosses(losses: Losses, name: string, e: Obj) {
    const client = isObject(e.client) ? e.client : {};
    // The names of the settings are Gatus's own. Their values can be secrets and are not shown.
    for (const key of Object.keys(client))
        if (!COPIED_CLIENT.includes(key) && client[key])
            losses.add("Client settings that were not copied", name, key);
    if (bool(e.graphql))
        losses.add(
            "GraphQL requests were not wrapped. Put the query in a JSON body yourself",
            name,
        );
    if (Array.isArray(e["maintenance-windows"]) && e["maintenance-windows"].length > 0)
        losses.add("Maintenance windows of a single endpoint were not copied", name);
    if (isObject(e["extra-labels"])) losses.add("Labels for metrics were not copied", name);
    if (isObject(e.ui)) losses.add("Display settings of an endpoint were not copied", name);
}

const MAX_VALUES = 1_000_000;
/** A few lines of YAML that refer to each other can stand for more values than fit in memory. */
function isTooLarge(root: unknown): boolean {
    let left = MAX_VALUES;
    const todo = [root];
    while (todo.length > 0) {
        const value = todo.pop();
        if (typeof value !== "object" || value === null) continue;
        const inside = Object.values(value);
        left -= inside.length;
        if (left < 0) return true;
        for (const x of inside) todo.push(x);
    }
    return false;
}

export function parseGatusConfig(yamlText: string): Plan {
    let config: unknown;
    try {
        config = Bun.YAML.parse(yamlText);
    } catch (cause) {
        throw new ImportError(`That is not valid YAML: ${(cause as Error).message.split("\n")[0]}`);
    }
    if (isTooLarge(config)) throw new ImportError("That file is too large when it is written out.");
    if (
        !isObject(config) ||
        !["endpoints", "external-endpoints", "suites"].some((key) => Array.isArray(config[key]))
    )
        throw new ImportError("This is not a Gatus config: it has no endpoints.");
    const plan = emptyPlan("gatus");
    const losses = new Losses(plan);
    const alerting = isObject(config.alerting) ? config.alerting : {};

    const usedTypes = new Set<string>();
    const refused = new Set<string>();
    const byRef = new Map<string, PlanChannel>();
    const channelFor = (name: string, type: string, override: unknown, recover: boolean) => {
        const base = isObject(alerting[type]) ? alerting[type] : null;
        if (!base) {
            losses.add(
                "These alert through a provider that is not set up under alerting",
                name,
                type || "no type",
            );
            return null;
        }
        usedTypes.add(type);
        const ref = `a:${type}:${JSON.stringify(override ?? "")}`;
        const found = byRef.get(ref);
        if (found) {
            found.sendOnRecovery ||= recover;
            return ref;
        }
        const { "default-alert": _drop, overrides, ...settings } = base;
        const merged = { ...settings, ...(isObject(override) ? override : {}) };
        const read = new Set<string>();
        const made = provider(type, merged, read);
        if (typeof made === "string") {
            if (!refused.has(type))
                plan.skipped.push({ kind: "channel", name: type, reason: made });
            refused.add(type);
            return ref;
        }
        for (const key of Object.keys(merged))
            if (!read.has(key)) losses.add("Alert settings that were not copied", type, key);
        if (type === "email" && /[,;]/.test(str(merged.to)))
            losses.add(
                "An email channel has one address, so only the first recipient gets alerts. Add a channel for each of the others",
                type,
            );
        if (Array.isArray(overrides) && overrides.length > 0)
            losses.add(
                "Some groups sent their alerts elsewhere (overrides). In Wakebird they all go to the main address",
                type,
                overrides.map((o) => str(o?.group)).join(", "),
            );
        if (Object.values(made.config).some((v) => ENV.test(v)))
            losses.add(
                "Alerts with a ${...} placeholder, which Gatus filled from the environment. Put in the real value yourself, or add the channel if it is left out",
                type,
            );
        const channel: PlanChannel = {
            ref,
            name: type[0]!.toUpperCase() + type.slice(1),
            sendOnRecovery: recover,
            ...made,
        };
        plan.channels.push(channel);
        byRef.set(ref, channel);
        return ref;
    };

    const alertsOf = (name: string, endpoint: Obj) => {
        const refs: string[] = [];
        let threshold = 0;
        const list = endpoint.alerts ?? [];
        if (!Array.isArray(list)) losses.add("The alerts could not be read", name);
        for (const a of Array.isArray(list) ? list : []) {
            if (!isObject(a)) {
                losses.add("The alerts could not be read", name);
                continue;
            }
            const type = str(a.type);
            const defaults = isObject(alerting[type]?.["default-alert"])
                ? alerting[type]["default-alert"]
                : {};
            const setting = (key: string) => a[key] ?? defaults[key];
            if (setting("enabled") === false) {
                losses.add("Alerts that are switched off were left out", name, type);
                continue;
            }
            const ref = channelFor(
                name,
                type,
                a["provider-override"],
                bool(setting("send-on-resolved")),
            );
            if (ref) refs.push(ref);
            threshold = Math.max(threshold, toNumber(setting("failure-threshold")) ?? 3);
            if (setting("description")) losses.add("Alert texts were not copied", name);
            if (setting("minimum-reminder-interval"))
                losses.add("Reminders were not copied. Set them on the monitor", name);
            if ((toNumber(setting("success-threshold")) ?? 2) > 2)
                losses.add("Wakebird reports a recovery after the first good check", name);
        }
        return {
            refs: [...new Set(refs)],
            retries:
                threshold > 0
                    ? losses.fit(Math.round(threshold) - 1, 0, 10, name, "retries")
                    : undefined,
        };
    };
    const labelOf = (e: Obj, fallback: string) => {
        const name = str(e.name) || fallback;
        return str(e.group) ? `${str(e.group)}/${name}` : name;
    };

    const checkedEvery = (value: unknown, fallback: number, label: string) => {
        const seconds = durationSec(value);
        if (value !== undefined && value !== "" && seconds === null)
            losses.add(
                "The interval could not be read, so a usual one is used",
                label,
                `${fallback} seconds`,
            );
        return Math.round(
            losses.fit(seconds ?? fallback, 20, 86_400, label, "seconds between checks"),
        );
    };

    eachRow(
        losses,
        "monitor",
        config.endpoints,
        (e) => labelOf(e, ""),
        (e, i) => {
            const name = str(e.name) || `Endpoint ${i + 1}`;
            const label = labelOf(e, name);
            const url = str(e.url).trim();
            const skip = (reason: string) =>
                void plan.skipped.push({ kind: "monitor", name: label, reason });

            for (const text of [url, str(e.body), JSON.stringify([e.headers, e.conditions])])
                if (ENV.test(text))
                    losses.add(
                        "Monitors with a ${...} placeholder, which Gatus filled from the environment. Put in the real value yourself, or add the monitor if it is left out",
                        label,
                    );
            const spec: MonitorSpec = { name: losses.cut(name, 100, label, "name") };
            const group = losses.cut(str(e.group), 60, label, "group name");
            if (group) spec.group = group;
            const client = isObject(e.client) ? e.client : {};

            const scheme = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(url);
            const kind = scheme?.[1]!.toLowerCase();
            const rest = scheme?.[2] ?? url;
            if (isObject(e.dns)) {
                const record = str(e.dns["query-type"]) || "A";
                if (!(DNS_TYPES as readonly string[]).includes(record))
                    return skip(`${record} DNS records are not supported`);
                spec.type = "dns";
                spec.url = str(e.dns["query-name"]).replace(/\.$/, "");
                spec.dnsType = record as (typeof DNS_TYPES)[number];
                if (/^[\d.]+$|:/.test(rest.split(":")[0]!) || /^[\d.]+(:\d+)?$/.test(rest))
                    spec.dnsServer = rest.replace(/:\d+$/, "");
                else if (isIP(/^\[(.+)\](:\d+)?$/.exec(rest)?.[1] ?? ""))
                    spec.dnsServer = /^\[(.+)\]/.exec(rest)![1]!;
                else if (rest)
                    losses.add(
                        "The resolver has a name and not an IP address. Wakebird asks its own resolver",
                        label,
                    );
                if (/^[\d.]+:(?!53$)\d+$/.test(rest))
                    losses.add("Resolvers are asked on port 53, not on their own port", label);
            } else if (kind === "http" || kind === "https") {
                spec.type = "http";
                spec.url = url;
                const method = str(e.method).toUpperCase();
                spec.method = (["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"] as const).find(
                    (m) => m === method,
                );
                if (method && !spec.method)
                    losses.add("The request method is not supported. GET is used", label);
                if (e.body !== undefined)
                    spec.body = losses.cut(str(e.body), 10_000, label, "request body");
                const headers = headerList(losses, label, e.headers);
                if (headers.length) spec.headers = headers;
            } else if (kind === "tcp") spec.url = `tcp://${rest}`;
            else if (kind === "icmp") {
                spec.type = "ping";
                spec.url = rest;
            } else if (kind === "ws" || kind === "wss") {
                spec.type = "websocket";
                spec.url = url;
            } else if (kind === "tls") {
                spec.type = "cert";
                spec.url = `https://${rest}`;
            } else return skip(`${kind ?? "this kind of"} endpoints are not supported`);

            if (e.enabled === false)
                losses.add("Disabled in Gatus, so these are imported paused", label);
            if (spec.type !== "http" && (e.body !== undefined || e.headers !== undefined))
                losses.add("A body and headers are only sent to websites", label);
            spec.intervalSec = checkedEvery(e.interval, 60, label);
            const timeout = durationSec(client.timeout ?? "");
            if (timeout)
                spec.timeoutMs = Math.round(
                    1000 * losses.fit(timeout, 1, 60, label, "seconds of timeout"),
                );
            if (bool(client.insecure)) spec.ignoreTls = true;
            if (bool(client["ignore-redirect"])) spec.followRedirects = false;
            endpointLosses(losses, label, e);

            const { certDays } = conditions(
                losses,
                label,
                spec,
                Array.isArray(e.conditions) ? e.conditions : [],
            );
            if (e.conditions !== undefined && !Array.isArray(e.conditions)) {
                losses.add("The conditions could not be read", label);
                delete spec.acceptedStatus;
            }
            const { refs, retries } = alertsOf(label, e);
            if (retries !== undefined) spec.retries = retries;
            if (certDays !== null && spec.type === "cert") spec.certWarnDays = certDays;
            plan.monitors.push({
                ref: `e:${i}`,
                spec,
                paused: e.enabled === false,
                channelRefs: refs,
            });
            if (certDays !== null && spec.type === "http")
                plan.monitors.push({
                    ref: `e:${i}:cert`,
                    spec: {
                        name: `${name} certificate`.slice(0, 100),
                        type: "cert",
                        url,
                        certWarnDays: certDays,
                        ...(group ? { group } : {}),
                    },
                    paused: e.enabled === false,
                    channelRefs: refs,
                });
        },
    );

    eachRow(
        losses,
        "monitor",
        config["external-endpoints"],
        (e) => labelOf(e, ""),
        (e, i) => {
            const name = str(e.name) || `External ${i + 1}`;
            const label = labelOf(e, name);
            const heartbeat = isObject(e.heartbeat) ? e.heartbeat.interval : undefined;
            const isTimed = (durationSec(heartbeat) ?? 0) > 0;
            if (!isTimed)
                losses.add(
                    "Gatus waits for no heartbeat here, and a push monitor always does. These are paused: set how often the job reports, then resume them",
                    label,
                );
            const { refs, retries } = alertsOf(label, e);
            const group = losses.cut(str(e.group), 60, label, "group name");
            endpointLosses(losses, label, e);
            if (e.enabled === false)
                losses.add("Disabled in Gatus, so these are imported paused", label);
            plan.monitors.push({
                ref: `x:${i}`,
                spec: {
                    type: "push",
                    name: losses.cut(name, 100, label, "name"),
                    intervalSec: isTimed ? checkedEvery(heartbeat, 300, label) : 300,
                    ...(retries !== undefined ? { retries } : {}),
                    ...(group ? { group } : {}),
                },
                paused: e.enabled === false || !isTimed,
                channelRefs: refs,
            });
            losses.add(
                "External endpoints became push monitors with new addresses. Point each job at its new push URL",
                label,
            );
        },
    );

    eachRow(
        losses,
        "monitor",
        config.suites,
        (suite) => suite.name,
        (suite, i) =>
            void plan.skipped.push({
                kind: "monitor",
                name: str(suite.name) || `Suite ${i + 1}`,
                reason: "suites are not supported",
            }),
        "Every suite",
    );
    for (const type of Object.keys(alerting))
        if (!usedTypes.has(type))
            losses.add("Alert providers that no endpoint uses were left out", type);
    for (const [key, value] of Object.entries(config))
        if (!READ_KEYS.includes(key) && value !== undefined && value !== null)
            losses.add("Settings of the Gatus server that were not copied", key);

    const m = isObject(config.maintenance) ? config.maintenance : null;
    if (m && m.enabled === false)
        plan.skipped.push({ kind: "window", name: "Maintenance", reason: SWITCHED_OFF });
    else if (m && plan.monitors.length > 0) {
        const minutes = Math.round((durationSec(m.duration ?? "1h") ?? 3600) / 60);
        const named = Array.isArray(m.every) ? m.every : [];
        const every = named
            .map((d: unknown) => DAYS.indexOf(str(d).toLowerCase()))
            .filter((d: number) => d >= 0);
        const start = str(m.start);
        const isTime = /^\d{2}:\d{2}$/.test(start);
        if (every.length < named.length || !isTime)
            losses.add(
                "Maintenance has a day or a start time that could not be read",
                "Maintenance",
            );
        plan.maintenance.push({
            title: "Maintenance",
            kind: every.length > 0 && every.length < 7 ? "weekly" : "daily",
            startTime: isTime ? start : "00:00",
            durationMin: losses.fit(minutes, 1, 10_080, "Maintenance", "minutes"),
            timezone: str(m.timezone) || "UTC",
            weekdays: every.length > 0 && every.length < 7 ? every : undefined,
            active: true,
            monitorRefs: plan.monitors.map((x) => x.ref),
        });
    }
    losses.report();
    return plan;
}
