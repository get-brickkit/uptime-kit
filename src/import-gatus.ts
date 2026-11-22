import type { ChannelConfig, ChannelKind } from "./channel-kinds";
import {
    ImportError,
    bool,
    clamp,
    durationSec,
    emptyPlan,
    headerList,
    isObject,
    objectOf,
    str,
    warn,
    type Plan,
    type PlanChannel,
} from "./import-plan";
import { DNS_TYPES, JSON_OPS } from "./schema";
import type { MonitorSpec } from "./writes";

type Obj = Record<string, any>;
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

/** The text of a Gatus condition split into `[LEFT]`, an operator and the right side. */
const CONDITION = /^(.+?)\s+(==|!=|<=|>=|<|>)\s+(.+)$/;
const ENV = /\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/;

/** A body template with Gatus's placeholders as ours. */
const template = (body: string) =>
    body
        .replaceAll("[ENDPOINT_NAME]", "{{monitor.name}}")
        .replaceAll("[ENDPOINT_GROUP]", "")
        .replaceAll("[ENDPOINT_URL]", "{{monitor.url}}")
        .replaceAll("[ALERT_TRIGGERED_OR_RESOLVED]", "{{status}}")
        .replaceAll("[ALERT_DESCRIPTION]", "{{message}}")
        .replaceAll("[RESULT_ERRORS]", "{{message}}");

/** `pat(*x*)` and `any(a, b)` and quotes taken off a condition's right side. */
const unwrap = (v: string) => v.trim().replace(/^"(.*)"$/s, "$1");
const inner = (v: string, fn: string) => {
    const m = new RegExp(`^${fn}\\((.*)\\)$`, "s").exec(v.trim());
    return m ? m[1]! : null;
};

/** The channel settings a Gatus provider holds, by our kind. A string is the problem. */
function provider(type: string, c: Obj): { kind: ChannelKind; config: ChannelConfig } | string {
    const get = (name: string) => str(c[name]).trim();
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
            const headers = Object.entries(objectOf(c.headers))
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

/** Accepted statuses from `[STATUS]` conditions: `== 200`, `== any(200, 201)`, `< 300`, `>= 200`. */
function acceptedStatus(plan: Plan, name: string, rules: [string, string][]): string | undefined {
    let lo = 0;
    let hi = 599;
    const exact: number[] = [];
    for (const [op, right] of rules) {
        const any = inner(right, "any");
        const values = (any ?? right).split(",").map((v) => Number(unwrap(v)));
        if (values.some((n) => !Number.isInteger(n))) {
            warn(plan, `${name}: the status condition "${op} ${right}" was not understood.`);
            continue;
        }
        if (op === "==") exact.push(...values);
        else if (op === "<") hi = Math.min(hi, values[0]! - 1);
        else if (op === "<=") hi = Math.min(hi, values[0]!);
        else if (op === ">") lo = Math.max(lo, values[0]! + 1);
        else if (op === ">=") lo = Math.max(lo, values[0]!);
        else warn(plan, `${name}: a status "!=" condition has no equivalent and was dropped.`);
    }
    if (exact.length) return [...new Set(exact)].join(",");
    if (lo === 0 && hi === 599) return undefined;
    return `${lo === 0 ? 200 : lo}-${hi}`;
}

const REGEX_CHARS = /[.+?^${}()|[\]\\]/g;
/** `pat(a*b)` as a regular expression. */
const patToRegex = (pat: string) =>
    `^${pat
        .split("*")
        .map((p) => p.replace(REGEX_CHARS, "\\$&"))
        .join(".*")}$`;

/** One endpoint's conditions as monitor options, and the extra certificate monitor they may ask for. */
function conditions(plan: Plan, name: string, spec: MonitorSpec, list: unknown[]) {
    const status: [string, string][] = [];
    let certDays: number | null = null;
    let usedJson = false;
    for (const raw of list) {
        const m = CONDITION.exec(str(raw).trim());
        if (!m) {
            warn(plan, `${name}: the condition "${str(raw)}" was not understood and was dropped.`);
            continue;
        }
        const [, left, op, right] = m as unknown as [string, string, string, string];
        const key = left.toUpperCase();
        if (key === "[STATUS]") status.push([op, right]);
        else if (key === "[RESPONSE_TIME]") {
            const secs = durationSec(unwrap(right));
            const value = /^\d+$/.test(unwrap(right))
                ? Number(unwrap(right))
                : secs === null
                  ? null
                  : secs * 1000;
            if (value !== null && (op === "<" || op === "<="))
                spec.maxResponseMs = clamp(Math.round(value), 0, 60_000);
            else warn(plan, `${name}: only "[RESPONSE_TIME] < N" is supported.`);
        } else if (key === "[CERTIFICATE_EXPIRATION]") {
            const secs = durationSec(unwrap(right));
            if (secs !== null && (op === ">" || op === ">="))
                certDays = clamp(Math.ceil(secs / 86_400), 1, 365);
            else warn(plan, `${name}: only "[CERTIFICATE_EXPIRATION] > 240h" is supported.`);
        } else if (key === "[CONNECTED]" || key === "[DNS_RCODE]") {
            if (!(op === "==" && ["true", "NOERROR"].includes(unwrap(right))))
                warn(
                    plan,
                    `${name}: the condition "${str(raw)}" has no equivalent and was dropped.`,
                );
        } else if (key === "[BODY]") {
            const pat = inner(right, "pat");
            if (pat !== null && (op === "==" || op === "!=")) {
                const core = pat.replace(/^\*+|\*+$/g, "");
                if (core.includes("*"))
                    warn(
                        plan,
                        `${name}: the pattern "${pat}" was cut to "${core.split("*").sort((a, b) => b.length - a.length)[0]}".`,
                    );
                spec.keyword = (
                    core.includes("*")
                        ? core.split("*").sort((a, b) => b.length - a.length)[0]!
                        : core
                ).slice(0, 200);
                spec.keywordMode = op === "==" ? "include" : "exclude";
            } else if (op === "==" || op === "!=") {
                // A plain text on the body: a DNS answer, or an exact body that is approximated as "contains".
                spec.keyword = unwrap(right).slice(0, 200);
                spec.keywordMode = op === "==" ? "include" : "exclude";
                if (spec.type !== "dns")
                    warn(plan, `${name}: an exact body match was approximated as "contains".`);
            } else warn(plan, `${name}: the body condition "${str(raw)}" was dropped.`);
        } else if (/^\[BODY\]\./i.test(left)) {
            if (usedJson) {
                warn(plan, `${name}: only one JSON condition is kept; "${str(raw)}" was dropped.`);
                continue;
            }
            usedJson = true;
            spec.jsonPath = left.slice("[BODY].".length).slice(0, 200);
            const any = inner(right, "any");
            const pat = inner(right, "pat");
            if (any !== null || pat !== null) {
                spec.jsonOp = "regex";
                spec.jsonExpected = (
                    any !== null
                        ? `^(${any
                              .split(",")
                              .map((v) => unwrap(v).replace(REGEX_CHARS, "\\$&"))
                              .join("|")})$`
                        : patToRegex(pat!)
                ).slice(0, 500);
                if (op === "!=")
                    warn(plan, `${name}: a negated pattern on a JSON value was kept as a match.`);
            } else {
                const mapped = op === "<=" ? "<" : op === ">=" ? ">" : op;
                spec.jsonOp = (JSON_OPS as readonly string[]).includes(mapped)
                    ? (mapped as never)
                    : "==";
                spec.jsonExpected = unwrap(right).slice(0, 500);
                if (mapped !== op)
                    warn(plan, `${name}: "${op}" on a JSON value was approximated as "${mapped}".`);
            }
        } else
            warn(plan, `${name}: the condition "${str(raw)}" has no equivalent and was dropped.`);
    }
    if (spec.type === "http" || spec.type === undefined) {
        const accepted = acceptedStatus(plan, name, status);
        if (accepted) spec.acceptedStatus = accepted;
    }
    return { certDays };
}

/** Gatus's `config.yaml` (or a directory's worth, joined): endpoints, external endpoints, alerting and maintenance. */
export function parseGatusConfig(yamlText: string): Plan {
    let config: unknown;
    try {
        config = Bun.YAML.parse(yamlText);
    } catch (cause) {
        throw new ImportError(`That is not valid YAML: ${(cause as Error).message.split("\n")[0]}`);
    }
    if (
        !isObject(config) ||
        !(Array.isArray(config.endpoints) || Array.isArray(config["external-endpoints"]))
    )
        throw new ImportError("This is not a Gatus config: it has no endpoints.");
    const plan = emptyPlan("gatus");
    const alerting = isObject(config.alerting) ? config.alerting : {};

    /** One channel per provider and override, made when an endpoint first asks for it. */
    const channelFor = (name: string, type: string, override: unknown, recover: boolean) => {
        const base = isObject(alerting[type]) ? alerting[type] : null;
        if (!base) {
            warn(plan, `${name} alerts through "${type}", which is not set up under alerting.`);
            return null;
        }
        const ref = `a:${type}:${JSON.stringify(override ?? "")}`;
        const found = plan.channels.find((c) => c.ref === ref);
        if (found) {
            found.sendOnRecovery ||= recover;
            return ref;
        }
        const { "default-alert": _drop, ...settings } = base;
        const made = provider(type, { ...settings, ...(isObject(override) ? override : {}) });
        if (typeof made === "string") {
            if (!plan.skipped.some((s) => s.name === type))
                plan.skipped.push({ kind: "channel", name: type, reason: made });
            return null;
        }
        if (Object.values(made.config).some((v) => ENV.test(v)))
            warn(
                plan,
                `The ${type} alert uses a \${...} placeholder. Gatus filled it from the environment: replace it with the real value in Notifications.`,
            );
        const channel: PlanChannel = {
            ref,
            name: type[0]!.toUpperCase() + type.slice(1),
            sendOnRecovery: recover,
            ...made,
        };
        plan.channels.push(channel);
        return ref;
    };

    const alertsOf = (name: string, endpoint: Obj) => {
        const refs: string[] = [];
        let threshold = 0;
        for (const a of Array.isArray(endpoint.alerts) ? endpoint.alerts : []) {
            if (!isObject(a) || a.enabled === false) continue;
            const type = str(a.type);
            const defaults = isObject(alerting[type]?.["default-alert"])
                ? alerting[type]["default-alert"]
                : {};
            const recover = bool(a["send-on-resolved"] ?? defaults["send-on-resolved"]);
            const ref = channelFor(name, type, a["provider-override"], recover);
            if (ref) refs.push(ref);
            threshold = Math.max(
                threshold,
                Number(a["failure-threshold"] ?? defaults["failure-threshold"] ?? 3),
            );
        }
        return {
            refs: [...new Set(refs)],
            retries: threshold > 0 ? clamp(threshold - 1, 0, 10) : undefined,
        };
    };

    for (const [i, e] of ((config.endpoints ?? []) as unknown[]).entries()) {
        if (!isObject(e)) continue;
        const group = str(e.group).slice(0, 60);
        const name = str(e.name) || `Endpoint ${i + 1}`;
        const url = str(e.url).trim();
        const label = group ? `${group}/${name}` : name;
        const skip = (reason: string) =>
            plan.skipped.push({ kind: "monitor", name: label, reason });
        if (e.enabled === false)
            warn(plan, `${label} is disabled in Gatus and was imported paused.`);
        for (const text of [url, str(e.body), JSON.stringify(e.headers ?? {})])
            if (ENV.test(text))
                warn(
                    plan,
                    `${label} uses a \${...} placeholder. Gatus filled it from the environment: replace it with the real value after the import.`,
                );

        const spec: MonitorSpec = { name: name.slice(0, 100) };
        if (group) spec.group = group;
        const interval = durationSec(e.interval ?? "60s");
        spec.intervalSec = clamp(Math.round(interval ?? 60), 20, 86_400);
        const client = isObject(e.client) ? e.client : {};
        const timeout = durationSec(client.timeout ?? "");
        if (timeout) spec.timeoutMs = clamp(Math.round(timeout * 1000), 1000, 60_000);
        if (bool(client.insecure)) spec.ignoreTls = true;
        if (bool(client["ignore-redirect"])) spec.followRedirects = false;

        const scheme = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(url);
        const kind = scheme?.[1]!.toLowerCase();
        const rest = scheme?.[2] ?? url;
        if (isObject(e.dns)) {
            const record = str(e.dns["query-type"]) || "A";
            if (!(DNS_TYPES as readonly string[]).includes(record)) {
                skip(`${record} DNS records are not supported`);
                continue;
            }
            spec.type = "dns";
            spec.url = str(e.dns["query-name"]).replace(/\.$/, "");
            spec.dnsType = record as (typeof DNS_TYPES)[number];
            if (/^[\d.]+$|:/.test(rest.split(":")[0]!) || /^[\d.]+(:\d+)?$/.test(rest))
                spec.dnsServer = rest.replace(/:\d+$/, "");
        } else if (kind === "http" || kind === "https") {
            spec.type = "http";
            spec.url = url;
            spec.method = (["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"] as const).find(
                (m) => m === str(e.method).toUpperCase(),
            );
            if (e.body !== undefined) spec.body = str(e.body).slice(0, 10_000);
            const headers = headerList(plan, label, e.headers);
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
        } else {
            skip(`${kind ?? "this kind of"} endpoints are not supported`);
            continue;
        }

        const { certDays } = conditions(
            plan,
            label,
            spec,
            Array.isArray(e.conditions) ? e.conditions : [],
        );
        const { refs, retries } = alertsOf(label, e);
        if (retries !== undefined) spec.retries = retries;
        if (certDays !== null && spec.type === "cert") spec.certWarnDays = certDays;
        plan.monitors.push({
            ref: `e:${i}`,
            spec,
            paused: e.enabled === false,
            channelRefs: refs,
        });
        // A certificate condition on a web endpoint is a monitor of its own: Uptime Kit checks the certificate apart from the page.
        if (certDays !== null && spec.type === "http" && url.startsWith("https"))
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
    }

    for (const [i, e] of ((config["external-endpoints"] ?? []) as unknown[]).entries()) {
        if (!isObject(e)) continue;
        const name = str(e.name) || `External ${i + 1}`;
        const heartbeat = durationSec(isObject(e.heartbeat) ? e.heartbeat.interval : "");
        const { refs, retries } = alertsOf(name, e);
        plan.monitors.push({
            ref: `x:${i}`,
            spec: {
                type: "push",
                name: name.slice(0, 100),
                intervalSec: clamp(Math.round(heartbeat ?? 300), 20, 86_400),
                ...(retries !== undefined ? { retries } : {}),
                ...(str(e.group) ? { group: str(e.group).slice(0, 60) } : {}),
            },
            paused: e.enabled === false,
            channelRefs: refs,
        });
    }
    if (config["external-endpoints"])
        warn(
            plan,
            "External endpoints became push monitors with new addresses: point each job at its new push URL.",
        );

    const m = isObject(config.maintenance) ? config.maintenance : null;
    if (m && m.enabled !== false && plan.monitors.length > 0) {
        const minutes = Math.round((durationSec(m.duration ?? "1h") ?? 3600) / 60);
        const every = (Array.isArray(m.every) ? m.every : [])
            .map((d: unknown) => DAYS.indexOf(str(d).toLowerCase()))
            .filter((d: number) => d >= 0);
        plan.maintenance.push({
            title: "Maintenance",
            kind: every.length > 0 && every.length < 7 ? "weekly" : "daily",
            startTime: /^\d{2}:\d{2}$/.test(str(m.start)) ? str(m.start) : "00:00",
            durationMin: clamp(minutes, 1, 10_080),
            timezone: str(m.timezone) || "UTC",
            weekdays: every.length > 0 && every.length < 7 ? every : undefined,
            active: true,
            monitorRefs: plan.monitors.map((x) => x.ref),
        });
    }
    return plan;
}
