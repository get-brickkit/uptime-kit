import type { ChannelConfig, ChannelKind } from "./channel-kinds";
import {
    ImportError,
    bool,
    clamp,
    emptyPlan,
    isObject,
    str,
    tagColor,
    toNumber,
    warn,
    type Plan,
} from "./import-plan";
import { DNS_TYPES } from "./schema";
import { guardedRequest, type Net } from "./ssrf";
import { slugOf, type MonitorSpec } from "./writes";

type Obj = Record<string, any>;

export interface CheckmateData {
    monitors: unknown[];
    notifications?: unknown[];
    statusPages?: unknown[];
    maintenance?: unknown[];
}

const idOf = (v: unknown): string => (isObject(v) ? str(v._id ?? v.id) : str(v));

const NOT_SUPPORTED: Record<string, string> = {
    docker: "docker monitors are not supported",
    pagespeed: "PageSpeed monitors are not supported",
    hardware: "hardware (agent) monitors are not supported",
    game: "game server monitors are not supported",
    grpc: "gRPC monitors are not supported",
};

/** A Checkmate notification as one of our channels. A string is the problem. */
function channel(n: Obj): { kind: ChannelKind; config: ChannelConfig } | string {
    const type = str(n.type)
        .toLowerCase()
        .replace(/[^a-z]/g, "");
    const address = str(n.address).trim();
    const need = (kind: ChannelKind, values: Record<string, string>) => {
        const lacking = Object.entries(values).find(([, v]) => v === "");
        return lacking
            ? `this ${type} notification has no ${lacking[0]}`
            : { kind, config: values };
    };
    switch (type) {
        case "email":
            return need("email", { email: address });
        case "webhook":
            return need("webhook", { url: address });
        case "slack":
            return need("slack", { url: address });
        case "discord":
            return need("discord", { url: address });
        case "pagerduty":
            return need("pagerduty", { routingKey: address });
        case "matrix":
            return need("matrix", {
                homeserver: str(n.homeserverUrl),
                roomId: str(n.roomId),
                accessToken: str(n.accessToken),
            });
        case "telegram":
            return need("telegram", {
                botToken: str(n.accessToken),
                chatId: address,
                ...(str(n.telegramThreadId) ? { threadId: str(n.telegramThreadId) } : {}),
            });
        case "ntfy":
            return need("ntfy", {
                server: address || "https://ntfy.sh",
                topic: str(n.topic),
                ...(str(n.accessToken) ? { token: str(n.accessToken) } : {}),
            });
        default:
            return `${str(n.type) || "this"} notifications are not supported`;
    }
}

const MATCH: Record<string, "==" | "contains" | "regex"> = {
    equal: "==",
    include: "contains",
    regex: "regex",
};

/** Checkmate's monitors (and, from a live pull, its notifications, status pages and maintenance windows) as a plan. */
export function parseCheckmate(data: CheckmateData): Plan {
    const plan = emptyPlan("checkmate");
    for (const raw of data.notifications ?? []) {
        if (!isObject(raw)) continue;
        const name = str(raw.notificationName ?? raw.name) || str(raw.type) || "Notification";
        const made = channel(raw);
        if (typeof made === "string") plan.skipped.push({ kind: "channel", name, reason: made });
        else
            plan.channels.push({
                ref: `n:${idOf(raw)}`,
                name: name.slice(0, 100),
                sendOnRecovery: true,
                ...made,
            });
    }
    for (const [i, m] of data.monitors.entries()) {
        if (!isObject(m)) continue;
        const name = str(m.name) || str(m.url) || `Monitor ${i + 1}`;
        const type = str(m.type).toLowerCase();
        const skip = (reason: string) => plan.skipped.push({ kind: "monitor", name, reason });
        const target = str(m.url).trim();
        const spec: MonitorSpec = {
            name: name.slice(0, 100),
            intervalSec: clamp(Math.round((toNumber(m.interval) ?? 60_000) / 1000), 20, 86_400),
        };
        const description = str(m.description);
        if (description) spec.description = description.slice(0, 500);
        const group = str(m.group);
        if (group) spec.group = group.slice(0, 60);
        const tags = (Array.isArray(m.tags) ? m.tags : [])
            .map((t: unknown) => (isObject(t) ? str(t.name) : str(t)))
            .filter(Boolean)
            .slice(0, 10)
            .map((t: string) => ({ name: t.slice(0, 30), color: tagColor("") }));
        if (tags.length) spec.tags = tags;

        if (type === "http") {
            spec.type = "http";
            spec.url = target;
            const method = str(m.method).toUpperCase();
            if (method) spec.method = method as never;
            if (bool(m.ignoreTlsErrors)) spec.ignoreTls = true;
            const extra = (Array.isArray(m.customUpCodes) ? m.customUpCodes : [])
                .map((c: unknown) => Number(c))
                .filter((c: number) => Number.isInteger(c) && c >= 100 && c <= 599);
            if (extra.length) spec.acceptedStatus = ["200-299", ...extra].join(",");
            if (bool(m.useAdvancedMatching) && str(m.expectedValue)) {
                const op = MATCH[str(m.matchMethod)] ?? "==";
                if (str(m.jsonPath)) {
                    spec.jsonPath = str(m.jsonPath).slice(0, 200);
                    spec.jsonOp = op;
                    spec.jsonExpected = str(m.expectedValue).slice(0, 500);
                } else {
                    spec.keyword = str(m.expectedValue).slice(0, 200);
                    spec.keywordMode = "include";
                    if (op !== "contains")
                        warn(
                            plan,
                            `${name}: matching the whole response was approximated as "contains".`,
                        );
                }
            }
        } else if (type === "ping") {
            spec.type = "ping";
            spec.url = target;
        } else if (type === "port") spec.url = `tcp://${target}:${toNumber(m.port) ?? 0}`;
        else if (type === "dns") {
            const record = str(m.dnsRecordType) || "A";
            if (!(DNS_TYPES as readonly string[]).includes(record)) {
                skip(`${record} DNS records are not supported`);
                continue;
            }
            spec.type = "dns";
            spec.url = target;
            spec.dnsType = record as (typeof DNS_TYPES)[number];
            if (/^[\d.]+$|:/.test(str(m.dnsServer))) spec.dnsServer = str(m.dnsServer);
        } else if (type === "heartbeat") spec.type = "push";
        else if (type === "websocket") {
            spec.type = "websocket";
            spec.url = target;
        } else {
            skip(NOT_SUPPORTED[type] ?? `${type || "this kind of"} monitors are not supported`);
            continue;
        }
        plan.monitors.push({
            ref: `m:${idOf(m) || i}`,
            spec,
            paused: m.isActive === false,
            channelRefs: (Array.isArray(m.notifications) ? m.notifications : []).map(
                (n: unknown) => `n:${idOf(n)}`,
            ),
        });
    }
    if (plan.monitors.some((m) => m.spec.type === "push"))
        warn(plan, "Heartbeat monitors got new push URLs: point each job at its new address.");

    const known = new Set(plan.monitors.map((m) => m.ref));
    for (const raw of data.statusPages ?? []) {
        if (!isObject(raw)) continue;
        const title = str(raw.companyName ?? raw.title ?? raw.name) || "Status";
        const refs = (Array.isArray(raw.monitors) ? raw.monitors : [])
            .map((m: unknown) => `m:${idOf(m)}`)
            .filter((r: string) => known.has(r));
        plan.statusPages.push({
            title: title.slice(0, 120),
            slug: slugOf(str(raw.url) || title),
            description: str(raw.subtitle ?? raw.description).slice(0, 1000),
            groups: refs.length ? [{ name: "Services", monitorRefs: refs }] : [],
        });
    }
    for (const raw of data.maintenance ?? []) {
        if (!isObject(raw)) continue;
        const title = str(raw.name ?? raw.title) || "Maintenance";
        const start = Date.parse(str(raw.start));
        const end = Date.parse(str(raw.end));
        const repeat = toNumber(raw.repeat) ?? 0;
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
            plan.skipped.push({
                kind: "window",
                name: title,
                reason: "it has no valid start and end",
            });
            continue;
        }
        const base = {
            title: title.slice(0, 200),
            active: raw.active !== false,
            monitorRefs: (Array.isArray(raw.monitors) ? raw.monitors : [])
                .map((m: unknown) => `m:${idOf(m)}`)
                .filter((r: string) => known.has(r)),
        };
        const at = new Date(start);
        const repeating = {
            startTime: `${String(at.getUTCHours()).padStart(2, "0")}:${String(at.getUTCMinutes()).padStart(2, "0")}`,
            durationMin: clamp(Math.round((end - start) / 60_000), 1, 10_080),
            timezone: "UTC",
            activeFrom: at.toISOString().slice(0, 10),
        };
        if (repeat === 0)
            plan.maintenance.push({ ...base, kind: "once", startsAt: start, endsAt: end });
        else if (repeat === 86_400_000)
            plan.maintenance.push({ ...base, ...repeating, kind: "daily" });
        else if (repeat === 604_800_000)
            plan.maintenance.push({
                ...base,
                ...repeating,
                kind: "weekly",
                weekdays: [at.getUTCDay()],
            });
        else
            plan.skipped.push({
                kind: "window",
                name: title,
                reason: "only daily and weekly repetition is supported",
            });
    }
    return plan;
}

/** `GET /api/v1/monitors/export/json`: `{ data: [...] }`, `{ data: { monitors } }` or a bare list. */
export function parseCheckmateExport(json: unknown): Plan {
    const data = typeof json === "string" ? parseJson(json) : json;
    const list = listOf(data, "monitors");
    if (!list)
        throw new ImportError(
            "This is not a Checkmate export: it has no list of monitors. Use the monitors export (Export > JSON).",
        );
    return parseCheckmate({ monitors: list });
}

const parseJson = (text: string): unknown => {
    try {
        return JSON.parse(text);
    } catch {
        throw new ImportError("That file is not valid JSON.");
    }
};

/** The list in a Checkmate answer: the body, its `data`, or `data.<key>` / `<key>`. */
const listOf = (body: unknown, key: string): unknown[] | null => {
    if (Array.isArray(body)) return body;
    if (!isObject(body)) return null;
    for (const v of [body.data, body[key], isObject(body.data) ? body.data[key] : undefined])
        if (Array.isArray(v)) return v;
    return null;
};

export interface CheckmateLogin {
    baseUrl: string;
    email: string;
    password: string;
}

const MAX_ANSWER = 5 * 1024 * 1024;

/**
 * Logs in to a Checkmate server and reads its monitors, notifications, status pages and maintenance windows.
 * The address is the person's, so every request goes through the SSRF guard; the password is used once and not kept.
 */
export async function pullCheckmate(net: Net, login: CheckmateLogin): Promise<Plan> {
    let base: URL;
    try {
        base = new URL(login.baseUrl.trim());
    } catch {
        throw new ImportError(
            "Enter the address of your Checkmate server, such as https://checkmate.example.com",
        );
    }
    if (base.protocol !== "https:" && base.protocol !== "http:")
        throw new ImportError("The address must start with https:// or http://");
    const root = `${base.origin}${base.pathname.replace(/\/+$/, "").replace(/\/api\/v1$/, "")}/api/v1`;
    const call = async (
        path: string,
        init: { method?: string; body?: string; token?: string } = {},
    ) => {
        let answer;
        try {
            answer = await guardedRequest(net, `${root}${path}`, {
                method: init.method ?? "GET",
                body: init.body,
                headers: {
                    accept: "application/json",
                    ...(init.body ? { "content-type": "application/json" } : {}),
                    ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
                },
                readBody: true,
                maxBody: MAX_ANSWER,
                signal: AbortSignal.timeout(20_000),
            });
        } catch (cause) {
            throw new ImportError(
                `Could not reach ${base.origin}: ${cause instanceof Error ? cause.message : "request failed"}`,
            );
        }
        let body: unknown = null;
        try {
            body = JSON.parse(answer.body);
        } catch {
            // Not JSON: the status says enough.
        }
        return { status: answer.status, body };
    };
    const signed = await call("/auth/login", {
        method: "POST",
        body: JSON.stringify({ email: login.email, password: login.password }),
    });
    if (signed.status === 401 || signed.status === 403)
        throw new ImportError("Checkmate refused that email and password.");
    const data = isObject(signed.body) && isObject(signed.body.data) ? signed.body.data : {};
    const token = str(data.token ?? data.accessToken ?? data.jwt);
    if (signed.status !== 200 || !token)
        throw new ImportError(`Checkmate did not return a login token (status ${signed.status}).`);

    const notes: string[] = [];
    const fetchList = async (path: string, key: string, required = false) => {
        const answer = await call(path, { token });
        const list = answer.status === 200 ? listOf(answer.body, key) : null;
        if (!list) {
            if (required)
                throw new ImportError(
                    `Checkmate did not return its monitors (status ${answer.status}).`,
                );
            notes.push(
                `Could not read ${key} from Checkmate (status ${answer.status}), so they were left out.`,
            );
        }
        return list ?? [];
    };
    const plan = parseCheckmate({
        monitors: await fetchList("/monitors/team", "monitors", true),
        notifications: await fetchList("/notifications/team", "notifications"),
        statusPages: await fetchList("/status-page/team", "statusPages"),
        maintenance: await fetchList("/maintenance-window/team", "maintenanceWindows"),
    });
    for (const note of notes) warn(plan, note);
    return plan;
}
