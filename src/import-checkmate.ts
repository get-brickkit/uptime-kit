import type { ChannelConfig, ChannelKind } from "../web/shared/channel-kinds";
import {
    ImportError,
    Losses,
    NOT_PUBLISHED,
    bool,
    clamp,
    eachRow,
    emptyPlan,
    headerList,
    isObject,
    str,
    tagColor,
    toNumber,
    warn,
    type Plan,
} from "./import-plan";
import { MAX_PATTERN } from "./regex";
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

/** With a user name, the token field holds the password. */
const hasNtfyLogin = (n: Obj) => n.ntfyAuthType === "basic" || str(n.ntfyUsername) !== "";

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
                ...(str(n.accessToken) && !hasNtfyLogin(n) ? { token: str(n.accessToken) } : {}),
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

/** How Checkmate names a row in another list. The names of tags and groups are not in what it gives out. */
const OBJECT_ID = /^[0-9a-f]{24}$/i;

function monitorLosses(losses: Losses, name: string, m: Obj, type: string) {
    const add = (kind: string, when: unknown, detail?: string) => {
        if (when) losses.add(kind, name, detail);
    };
    add(
        "These monitors used a proxy. Wakebird connects to them directly",
        str(m.proxyId) || m.proxyMode === "custom",
    );
    add("Checks from other places were not copied. Add locations in Wakebird", m.geoCheckEnabled);
    add(
        "Checkmate waited for a share of failed checks. Set retries on these monitors instead",
        (toNumber(m.statusWindowSize) ?? 5) !== 5 ||
            (toNumber(m.statusWindowThreshold) ?? 60) !== 60,
    );
    if (type !== "http") return;
    add(
        "The sign-in token is not in what Checkmate gave, so add an Authorization header",
        m.secretSet && !str(m.secret),
    );
    add(
        "The request headers are not in what Checkmate gave, so add them again",
        Array.isArray(m.headerKeys) && m.headerKeys.length > 0 && !Array.isArray(m.headers),
    );
}

export function parseCheckmate(data: CheckmateData): Plan {
    const plan = emptyPlan("checkmate");
    const losses = new Losses(plan);
    eachRow(
        losses,
        "channel",
        data.notifications,
        (raw) => raw.notificationName ?? raw.name,
        (raw) => {
            const name = str(raw.notificationName ?? raw.name) || str(raw.type) || "Notification";
            const made = channel(raw);
            if (typeof made === "string")
                plan.skipped.push({ kind: "channel", name, reason: made });
            else {
                if (made.kind === "ntfy" && hasNtfyLogin(raw))
                    losses.add(
                        "Channel settings that were not copied",
                        name,
                        "user name and password",
                    );
                plan.channels.push({
                    ref: `n:${idOf(raw)}`,
                    name: losses.cut(name, 100, name, "name"),
                    sendOnRecovery: true,
                    ...made,
                });
            }
        },
    );
    eachRow(
        losses,
        "monitor",
        data.monitors,
        (m) => m.name,
        (m, i) => {
            const name = str(m.name) || `Monitor ${i + 1}`;
            const type = str(m.type).toLowerCase();
            const skip = (reason: string) =>
                void plan.skipped.push({ kind: "monitor", name, reason });
            const target = str(m.url).trim();
            const spec: MonitorSpec = { name: losses.cut(name, 100, name, "name") };

            if (type === "http") {
                spec.type = "http";
                spec.url = target;
                const method = str(m.method).toUpperCase();
                if (method) spec.method = method;
                if (bool(m.ignoreTlsErrors)) spec.ignoreTls = true;
                const wanted = Array.isArray(m.customUpCodes) ? m.customUpCodes : [];
                const extra = wanted
                    .map((c: unknown) => Number(c))
                    .filter((c: number) => Number.isInteger(c) && c >= 100 && c <= 599);
                if (extra.length < wanted.length)
                    losses.add("An accepted status code that is not one was dropped", name);
                if (extra.length) spec.acceptedStatus = ["200-299", ...extra].join(",");
                const secret = str(m.secret).trim();
                const headers = headerList(
                    losses,
                    name,
                    m.headers,
                    secret ? [{ name: "Authorization", value: `Bearer ${secret}` }] : [],
                );
                if (headers.length) spec.headers = headers;
                if (bool(m.useAdvancedMatching) && str(m.expectedValue)) {
                    const op = MATCH[str(m.matchMethod)] ?? "==";
                    const pattern = op === "regex" ? str(m.expectedValue) : "";
                    const isTooLong =
                        op === "==" && str(m.jsonPath) !== "" && str(m.expectedValue).length > 500;
                    if (
                        isTooLong ||
                        (pattern && (!str(m.jsonPath) || pattern.length > MAX_PATTERN))
                    )
                        losses.add(
                            "The expected value cannot be used in Wakebird, so the answer is not compared",
                            name,
                            isTooLong ? "too long" : "a regular expression",
                        );
                    else if (str(m.jsonPath)) {
                        spec.jsonPath = losses.cut(str(m.jsonPath), 200, name, "JSON path");
                        spec.jsonOp = op;
                        spec.jsonExpected = losses.cut(
                            str(m.expectedValue),
                            500,
                            name,
                            "expected value",
                        );
                    } else {
                        spec.keyword = losses.cut(str(m.expectedValue), 200, name, "keyword");
                        spec.keywordMode = "include";
                        if (op !== "contains")
                            losses.add(
                                'Matching the whole response became "contains". Check these',
                                name,
                            );
                    }
                }
            } else if (type === "ping") {
                spec.type = "ping";
                spec.url = target;
            } else if (type === "port") spec.url = `tcp://${target}:${toNumber(m.port) ?? 0}`;
            else if (type === "dns") {
                const record = str(m.dnsRecordType) || "A";
                if (!(DNS_TYPES as readonly string[]).includes(record))
                    return skip(`${record} DNS records are not supported`);
                spec.type = "dns";
                spec.url = target;
                spec.dnsType = record as (typeof DNS_TYPES)[number];
                const server = str(m.dnsServer);
                if (/^[\d.]+$|:/.test(server)) spec.dnsServer = server;
                else if (server)
                    losses.add(
                        "The resolver has a name and not an IP address. Wakebird asks its own resolver",
                        name,
                    );
            } else if (type === "heartbeat") {
                spec.type = "push";
                losses.add(
                    "Heartbeat monitors get new push URLs. Point each job at its new address after the import",
                    name,
                );
            } else if (type === "websocket") {
                spec.type = "websocket";
                spec.url = target;
            } else
                return skip(
                    NOT_SUPPORTED[type] ?? `${type || "this kind of"} monitors are not supported`,
                );

            spec.intervalSec = Math.round(
                losses.fit(
                    (toNumber(m.interval) ?? 60_000) / 1000,
                    20,
                    86_400,
                    name,
                    "seconds between checks",
                ),
            );
            const description = losses.cut(str(m.description), 500, name, "description");
            if (description) spec.description = description;
            const group = str(m.group);
            if (group && !OBJECT_ID.test(group))
                spec.group = losses.cut(group, 60, name, "group name");
            else if (group || str(m.groupId))
                losses.add(
                    "Checkmate does not give the name of the group, so it was left out",
                    name,
                );
            const tagNames = (Array.isArray(m.tags) ? m.tags : [])
                .map((t: unknown) => (isObject(t) ? str(t.name) : str(t)))
                .filter(Boolean);
            const tags = tagNames.filter((t: string) => !OBJECT_ID.test(t));
            if (tags.length < tagNames.length)
                losses.add(
                    "Checkmate does not give the names of tags, so they were left out",
                    name,
                );
            if (tags.length > 10) losses.add("Only the first 10 tags were kept", name);
            if (tags.length)
                spec.tags = tags.slice(0, 10).map((t: string) => ({
                    name: losses.cut(t, 30, name, "a tag"),
                    color: tagColor(""),
                }));
            monitorLosses(losses, name, m, type);
            plan.monitors.push({
                ref: `m:${idOf(m) || i}`,
                spec,
                paused: m.isActive === false,
                channelRefs: (Array.isArray(m.notifications) ? m.notifications : []).map(
                    (n: unknown) => `n:${idOf(n)}`,
                ),
            });
        },
    );

    const known = new Set(plan.monitors.map((m) => m.ref));
    const refsOf = (list: unknown) =>
        (Array.isArray(list) ? list : [])
            .map((m: unknown) => `m:${idOf(m)}`)
            .filter((r: string) => known.has(r));
    const titleOf = (raw: Obj) => str(raw.companyName ?? raw.title ?? raw.name);
    eachRow(losses, "page", data.statusPages, titleOf, (raw) => {
        const title = titleOf(raw) || "Status";
        if (raw.isPublished === false) {
            plan.skipped.push({
                kind: "page",
                name: title,
                reason: NOT_PUBLISHED,
            });
            return;
        }
        if (isObject(raw.logo))
            losses.add("The logo was not copied. Set its address on the status page", title);
        const settings = {
            color: !["", "#4169E1"].includes(str(raw.color)),
            theme: !["", "refined"].includes(str(raw.theme)),
            "time zone": !["", "Etc/UTC", "UTC"].includes(str(raw.timezone)),
            "hiding charts": raw.showCharts === false,
            "hiding uptime": raw.showUptimePercentage === false,
            "hardware details": raw.showInfrastructure === true,
            "sign-in link": raw.showAdminLoginLink === true,
        };
        for (const [what, isLost] of Object.entries(settings))
            if (isLost) losses.add("Status page settings that were not copied", title, what);
        const refs = refsOf(raw.monitors);
        if (refs.length === 0 && Array.isArray(raw.monitors) && raw.monitors.length > 0) {
            const reason = "none of its monitors can be imported";
            plan.skipped.push({ kind: "page", name: title, reason });
            return;
        }
        const css = str(raw.customCSS);
        plan.statusPages.push({
            title: losses.cut(title, 120, title, "title"),
            slug: slugOf(str(raw.url) || title),
            description: losses.cut(
                str(raw.subtitle ?? raw.description),
                1000,
                title,
                "description",
            ),
            theme: (["light", "dark"] as const).find((x) => x === str(raw.themeMode)) ?? "auto",
            ...(css ? { customCss: losses.css(css, title) } : {}),
            ...(str(raw.customDomain) ? { domain: str(raw.customDomain) } : {}),
            groups: refs.length ? [{ name: "Services", monitorRefs: refs }] : [],
        });
    });
    eachRow(
        losses,
        "window",
        data.maintenance,
        (raw) => raw.name ?? raw.title,
        (raw) => {
            const title = str(raw.name ?? raw.title) || "Maintenance";
            const skip = (reason: string) =>
                void plan.skipped.push({ kind: "window", name: title, reason });
            const start = Date.parse(str(raw.start));
            const end = Date.parse(str(raw.end));
            const repeat = toNumber(raw.repeat) ?? 0;
            if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start)
                return skip("it has no valid start and end");
            const base = {
                title: losses.cut(title, 200, title, "title"),
                active: raw.active !== false,
                monitorRefs: refsOf(raw.monitorIds ?? raw.monitors),
            };
            const at = new Date(start);
            const repeating = {
                startTime: `${String(at.getUTCHours()).padStart(2, "0")}:${String(at.getUTCMinutes()).padStart(2, "0")}`,
                durationMin: clamp(Math.round((end - start) / 60_000), 1, 10_080),
                timezone: "UTC",
                activeFrom: at.toISOString().slice(0, 10),
            };
            if (repeat !== 0 && repeat !== 86_400_000 && repeat !== 604_800_000)
                return skip("only daily and weekly repetition is supported");
            if (base.monitorRefs.length === 0) return skip("none of its monitors can be imported");
            if (repeat === 0)
                plan.maintenance.push({ ...base, kind: "once", startsAt: start, endsAt: end });
            else if (repeat === 86_400_000)
                plan.maintenance.push({ ...base, ...repeating, kind: "daily" });
            else
                plan.maintenance.push({
                    ...base,
                    ...repeating,
                    kind: "weekly",
                    weekdays: [at.getUTCDay()],
                });
        },
    );
    losses.report();
    return plan;
}

export function parseCheckmateExport(json: unknown): Plan {
    const data = typeof json === "string" ? parseJson(json) : json;
    const list = listOf(data, "monitors");
    if (!list)
        throw new ImportError(
            "This is not a Checkmate export: it has no list of monitors. Use the monitors export (Export > JSON).",
        );
    const plan = parseCheckmate({ monitors: list });
    warn(
        plan,
        "An export holds only monitors. Read them from your running Checkmate to bring notifications, status pages and maintenance too.",
    );
    return plan;
}

const parseJson = (text: string): unknown => {
    try {
        return JSON.parse(text);
    } catch {
        throw new ImportError("That file is not valid JSON.");
    }
};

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
        } catch {}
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
