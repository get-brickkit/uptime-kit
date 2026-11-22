import { toWireError } from "@brickkit/core";
import { and, eq } from "drizzle-orm";
import { ApiError } from "./api";
import { CHANNEL_SPECS, type ChannelConfig, type ChannelKind } from "./channel-kinds";
import { normalizeConfig } from "./channels";
import { channels, monitors } from "./schema";

/**
 * Calls one of the service's own actions or resource operations in process, by name (`monitor.create`), as the
 * organization the caller acts for. The CRUD resources check everything a write needs (limits, public targets,
 * own ids), so the agent tools have no second set of rules.
 */
export type Call = (name: string, input?: unknown) => Promise<any>;
const tcpPort = /^([A-Za-z0-9.-]{1,253}):(\d{1,5})$/;

export type MonitorSpec = {
    url?: string;
    type?: "http" | "tcp" | "cert" | "ping" | "dns" | "push" | "websocket";
    name?: string;
    intervalSec?: number;
    retries?: number;
    timeoutMs?: number;
    keyword?: string;
    keywordMode?: "include" | "exclude";
    acceptedStatus?: string;
    method?: string;
    headers?: { name: string; value: string }[];
    body?: string;
    ignoreTls?: boolean;
    followRedirects?: boolean;
    invert?: boolean;
    maxResponseMs?: number;
    jsonPath?: string;
    jsonOp?: string;
    jsonExpected?: string;
    dnsType?: string;
    dnsServer?: string;
    retryIntervalSec?: number;
    resendMinutes?: number;
    description?: string;
    tags?: { name: string; color: string }[];
    group?: string;
    certWarnDays?: number;
    channelIds?: string[];
};

const bareHost = /^[A-Za-z0-9.-]{1,253}$/;

/** What a monitor needs from `https://site`, `tcp://host:port`, `host:port`, `ping://host`, `ws://host/path` or a bare host name. A push monitor needs no address, and a dns one needs its type said. Refuses what it cannot read. */
export function monitorFields(spec: MonitorSpec): Record<string, unknown> {
    const { url: raw = "", type, name, ...rest } = spec;
    const text = raw.trim();
    if (type === "push") return { name: (name ?? "Heartbeat").slice(0, 100), type, ...rest };
    const ping = /^ping:\/\/(.+)$/i.exec(text)?.[1];
    if (type === "ping" || type === "dns" || ping) {
        const host = (ping ?? text.replace(/^dns:\/\//i, "")).replace(/\/$/, "");
        if (!bareHost.test(host))
            throw new ApiError(
                400,
                "bad_request",
                `${text} is not a host name to ${type ?? "ping"}`,
            );
        return { name: (name ?? host).slice(0, 100), type: type ?? "ping", host, ...rest };
    }
    if (type === "websocket" || /^wss?:\/\//i.test(text)) {
        if (!/^wss?:\/\/[^/]+/i.test(text))
            throw new ApiError(400, "bad_request", `${text} is not a ws:// or wss:// address`);
        return {
            name: (name ?? new URL(text.replace(/^ws/i, "http")).hostname).slice(0, 100),
            type: "websocket",
            url: text,
            ...rest,
        };
    }
    if (text === "") throw new ApiError(400, "bad_request", "A monitor needs an address");
    let shape: { type: string; url: string; host: string; port: number; label: string };
    const tcp =
        /^tcp:\/\/(.+)$/i.exec(text)?.[1] ?? (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? null : text);
    const hostPort = tcp ? tcpPort.exec(tcp.replace(/\/$/, "")) : null;
    if (/^https?:\/\//i.test(text)) {
        let host: string;
        try {
            host = new URL(text).hostname;
        } catch {
            throw new ApiError(400, "bad_request", `Not a URL: ${text}`);
        }
        if (type === "tcp")
            throw new ApiError(
                400,
                "bad_request",
                `${text} is a URL: a tcp monitor needs host:port`,
            );
        shape = { type: type ?? "http", url: text, host: "", port: 0, label: host };
    } else if (hostPort) {
        const port = Number(hostPort[2]);
        shape = { type: "tcp", url: "", host: hostPort[1]!, port, label: `${hostPort[1]}:${port}` };
        if (type && type !== "tcp")
            throw new ApiError(
                400,
                "bad_request",
                `${text} is a host and port: only a tcp monitor fits`,
            );
    } else if (/^[A-Za-z0-9.-]+\.[A-Za-z]{2,}(\/.*)?$/.test(text)) {
        shape = {
            type: type ?? "http",
            url: `https://${text}`,
            host: "",
            port: 0,
            label: text.split("/")[0]!,
        };
    } else
        throw new ApiError(
            400,
            "bad_request",
            `Cannot tell what to monitor from "${text}". Use an http(s) URL, or host:port for TCP`,
        );
    return {
        name: (name ?? shape.label).slice(0, 100),
        type: shape.type,
        url: shape.type === "tcp" ? "" : shape.url,
        host: shape.host,
        port: shape.port,
        ...rest,
    };
}

/** The address a status page gets from its title: lower case words joined by dashes, at most 50 characters. */
export const slugOf = (title: string) =>
    title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 50)
        .replace(/-+$/, "") || "status";

const channelName = (kind: string) => (kind[0]!.toUpperCase() + kind.slice(1)).replace("_", " ");
/** A channel's settings, or the one value that kinds with a single setting (a URL, an address, a key) need. */
export type ChannelInput = string | Record<string, string>;
export type Alert = Partial<Record<ChannelKind, ChannelInput>>;

/** The settings a tool call named: a string stands for the kind's first required setting. */
export function configOf(kind: ChannelKind, input: ChannelInput): ChannelConfig {
    if (typeof input !== "string") return input;
    const first = CHANNEL_SPECS[kind].fields.find((f) => f.required);
    if (!first || CHANNEL_SPECS[kind].fields.filter((f) => f.required).length > 1)
        throw new ApiError(400, "bad_request", `A ${kind} channel needs its settings in config`);
    return { [first.name]: input };
}

/** The channel of this organization with the same kind and settings (cleaned for the kind, so order and defaults do not matter), if any. */
export async function findChannel(
    db: any,
    orgId: string,
    kind: ChannelKind,
    config: ChannelConfig,
): Promise<{ id: string } | undefined> {
    const wanted = normalizeConfig(kind, config);
    const key = (c: ChannelConfig) => JSON.stringify(Object.entries(c).sort());
    return (
        await db
            .select({ id: channels.id, config: channels.config })
            .from(channels)
            .where(and(eq(channels.orgId, orgId), eq(channels.kind, kind as any)))
    ).find((c: { config: ChannelConfig }) => wanted.config && key(c.config) === key(wanted.config));
}

/** The monitor of this organization that watches what `fields` (from `monitorFields`) says, if any. */
export async function findMonitor(
    db: any,
    orgId: string,
    fields: Record<string, unknown>,
): Promise<{ id: string; name: string; channelIds: string[] } | undefined> {
    const [existing] = await db
        .select({ id: monitors.id, name: monitors.name, channelIds: monitors.channelIds })
        .from(monitors)
        .where(
            and(
                eq(monitors.orgId, orgId),
                eq(monitors.type, fields.type as any),
                eq(monitors.url, (fields.url as string | undefined) ?? ""),
                eq(monitors.host, (fields.host as string | undefined) ?? ""),
                eq(monitors.port, (fields.port as number | undefined) ?? 0),
            ),
        );
    return existing;
}

/** Everything an agent may do to an organization's monitors, channels and status pages, each as the organization's own resources allow. */
/** A page password is checked before anything is written, so a short one does not leave a half made page. */
const checkPassword = (password: string | undefined) => {
    if (password && password.length < 6)
        throw new ApiError(400, "bad_request", "A page password needs 6 characters or more");
};

export function createWriteApi({ db, baseURL }: { db: any; baseURL: string }) {
    const monitor = {
        create: async (call: Call, spec: MonitorSpec) => {
            const made = await call("monitor.create", monitorFields(spec));
            return {
                id: made.id as string,
                name: made.name as string,
                type: made.type as string,
                // The address the job calls to say it is alive.
                ...(made.pushToken
                    ? { pushUrl: `${baseURL.replace(/\/$/, "")}/api/push/${made.pushToken}` }
                    : {}),
            };
        },
        update: (call: Call, id: string, data: Record<string, unknown>) =>
            call("monitor.update", { id, data }),
        remove: (call: Call, id: string) => call("monitor.delete", { id }),
        checkNow: (call: Call, id: string) => call("check", { id }),
    };

    const channel = {
        /** Settings are masked, as on the dashboard: where a webhook points, the end of a token. */
        list: async (call: Call) =>
            ((await call("channel.list", {})).items as any[]).map((c) => ({
                id: c.id,
                name: c.name,
                kind: c.kind,
                config: c.config,
                sendOnRecovery: c.sendOnRecovery,
            })),
        create: (
            call: Call,
            data: { name: string; kind: string; config: ChannelConfig; sendOnRecovery?: boolean },
        ) => call("channel.create", data),
        remove: (call: Call, id: string) => call("channel.delete", { id }),
        test: (call: Call, id: string) => call("testChannel", { id }),
        /** A webhook's signing secret: made here, in the answer once. */
        sign: async (call: Call, id: string) =>
            (await call("rotateChannelSecret", { id })).secret as string,
    };

    const pages = {
        list: async (call: Call) => (await call("statusPage.list", {})).items as any[],
        bySlug: async (call: Call, slug: string) => {
            const found = (await pages.list(call)).find((p) => p.slug === slug);
            if (!found) throw new ApiError(404, "not_found", "No such status page");
            return found;
        },
        /** A slug taken from the title may be taken by someone else's page: try it, then with a suffix. */
        create: async (
            call: Call,
            data: {
                title: string;
                slug?: string;
                description?: string;
                groups: unknown[];
                [setting: string]: unknown;
            },
            password?: string,
        ) => {
            checkPassword(password);
            const explicit = data.slug !== undefined;
            const base = data.slug ?? slugOf(data.title);
            for (let attempt = 0; ; attempt++) {
                const slug =
                    attempt === 0
                        ? base
                        : `${base.slice(0, 44)}-${Math.random().toString(36).slice(2, 7)}`;
                try {
                    const made = await call("statusPage.create", { ...data, slug });
                    if (password) await call("setPagePassword", { id: made.id, password });
                    return { id: made.id as string, slug, url: `${baseURL}/status/${slug}` };
                } catch (cause) {
                    if (explicit || attempt >= 3 || statusOf(cause) !== 409) throw cause;
                }
            }
        },
        update: async (
            call: Call,
            slug: string,
            data: Record<string, unknown>,
            password?: string,
        ) => {
            checkPassword(password);
            const page = await pages.bySlug(call, slug);
            if (Object.keys(data).length > 0)
                await call("statusPage.update", { id: page.id, data });
            if (password !== undefined) await call("setPagePassword", { id: page.id, password });
            return { id: page.id as string, slug: (data.slug as string | undefined) ?? slug };
        },
        post: async (
            call: Call,
            slug: string,
            data: { title: string; body: string; severity: string; resolved: boolean },
        ) => {
            const page = await pages.bySlug(call, slug);
            const made = await call("statusPost.create", { ...data, pageId: page.id });
            return { id: made.id as string };
        },
    };

    /** One-shot: channels for the alerts (reused when the same kind and target exist), monitors on them, a page over the monitors. */
    const setup = async (
        call: Call,
        orgId: string,
        input: { urls: string[]; alert?: Alert; statusPage?: { title: string; slug?: string } },
    ) => {
        const channelResults: Record<string, unknown>[] = [];
        const channelIds: string[] = [];
        for (const [kind, value] of Object.entries(input.alert ?? {})) {
            if (!value) continue;
            try {
                const config = configOf(kind as ChannelKind, value);
                const same = await findChannel(db, orgId, kind as ChannelKind, config);
                const id: string =
                    same?.id ??
                    (
                        await channel.create(call, {
                            name: channelName(kind),
                            kind,
                            config,
                        })
                    ).id;
                channelIds.push(id);
                channelResults.push({ kind, ok: true, id, reused: Boolean(same) });
            } catch (cause) {
                channelResults.push({ kind, ok: false, error: message(cause) });
            }
        }
        const monitorResults: Record<string, unknown>[] = [];
        for (const url of input.urls) {
            try {
                const fields = monitorFields({ url });
                const existing = await findMonitor(db, orgId, fields);
                if (existing) {
                    const merged = [...new Set([...existing.channelIds, ...channelIds])];
                    if (merged.length !== existing.channelIds.length)
                        await monitor.update(call, existing.id, { channelIds: merged });
                    monitorResults.push({
                        url,
                        ok: true,
                        id: existing.id,
                        name: existing.name,
                        reused: true,
                    });
                } else
                    monitorResults.push({
                        url,
                        ok: true,
                        ...(await monitor.create(call, { url, channelIds })),
                    });
            } catch (cause) {
                monitorResults.push({ url, ok: false, error: message(cause) });
            }
        }
        let statusPage: Record<string, unknown> | undefined;
        const ids = monitorResults.filter((m) => m.ok).map((m) => m.id as string);
        if (input.statusPage && ids.length > 0)
            try {
                statusPage = {
                    ok: true,
                    ...(await pages.create(call, {
                        ...input.statusPage,
                        description: "",
                        groups: [{ name: "Services", monitorIds: ids }],
                    })),
                };
            } catch (cause) {
                statusPage = { ok: false, error: message(cause) };
            }
        return {
            channels: channelResults,
            monitors: monitorResults,
            ...(statusPage ? { statusPage } : {}),
        };
    };

    return { monitor, channel, pages, setup };
}
export type WriteApi = ReturnType<typeof createWriteApi>;

/** The HTTP status a failure answers with: Brick's own (`Conflict`, `BrickError`) through `toWireError`, an `ApiError` its own. */
export const statusOf = (cause: unknown): number | undefined =>
    cause instanceof ApiError
        ? cause.status
        : cause instanceof Error
          ? toWireError(cause as Parameters<typeof toWireError>[0]).status
          : undefined;

export const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));
