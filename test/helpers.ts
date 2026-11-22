import { afterEach, expect } from "bun:test";
import { resetGlobalRegistry } from "@brickkit/core";
import { eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { member } from "../src/auth-schema";
import { createMonitorApp, type MonitorAppOptions } from "../src/create-app";
import { Notifier, NotifyFailed, type Notice } from "../src/notify";
import { Probe, ProbeFailed } from "../src/probe";
import type { Net } from "../src/ssrf";
import { prepareDatabase } from "./db";

const ORIGIN = "http://localhost:5179";

/** What the fake network answers. Change it between checks. */
export interface World {
    /** Addresses (urls, or `host:port`) that refuse the connection. */
    down: Set<string>;
    status: number;
    body: string;
    certDays: number;
    latencyMs: number;
    /** What a DNS lookup returns. */
    records: string[];
    /** The last request an http probe was handed. */
    lastHttp?: unknown;
}
export const world = (): World => ({
    down: new Set(),
    status: 200,
    body: "",
    certDays: 90,
    latencyMs: 12,
    records: ["93.184.216.34"],
});

/** A probe with no network, driven by a `World`. */
export const fakeProbe = (w: World) =>
    Layer.succeed(Probe, {
        http: (target) =>
            (w.lastHttp = target) && w.down.has(target.url)
                ? Effect.fail(new ProbeFailed({ reason: "connection refused" }))
                : Effect.succeed({
                      status: w.status,
                      body: w.body,
                      latencyMs: w.latencyMs,
                  }),
        tcp: ({ host, port }) =>
            w.down.has(`${host}:${port}`)
                ? Effect.fail(new ProbeFailed({ reason: "connection refused" }))
                : Effect.succeed({ latencyMs: w.latencyMs }),
        ping: ({ host }) =>
            w.down.has(host)
                ? Effect.fail(new ProbeFailed({ reason: "no reply to ping" }))
                : Effect.succeed({ latencyMs: w.latencyMs }),
        dns: ({ host }) =>
            w.down.has(host)
                ? Effect.fail(new ProbeFailed({ reason: "ENOTFOUND" }))
                : Effect.succeed({ records: w.records, latencyMs: w.latencyMs }),
        websocket: ({ url }) =>
            w.down.has(url)
                ? Effect.fail(new ProbeFailed({ reason: "no upgrade" }))
                : Effect.succeed({ latencyMs: w.latencyMs }),
        cert: ({ host }) =>
            w.down.has(host)
                ? Effect.fail(new ProbeFailed({ reason: "handshake failed" }))
                : Effect.succeed({ daysLeft: w.certDays, latencyMs: w.latencyMs }),
    });

/** A network where these names resolve to these addresses, and nothing else does. */
export const fakeNet = (
    hosts: Record<string, string[]>,
    allowed: (address: string) => boolean,
): Net & { lookups: string[] } => {
    const lookups: string[] = [];
    return {
        lookups,
        resolve: async (host) => {
            lookups.push(host);
            const found = hosts[host];
            if (!found) throw new Error(`${host} did not resolve`);
            return found;
        },
        allowed,
    };
};

export interface Sent {
    kind: string;
    /** The address or email the channel points at, for short assertions. */
    target: string;
    config: Record<string, string>;
    notice: Notice;
}
/** A notifier that records what it was asked to send. Targets in `failing` refuse. */
export const fakeNotifier = () => {
    const sent: Sent[] = [];
    const failing = new Set<string>();
    const layer = Layer.succeed(Notifier, {
        send: (channel, notice) => {
            const target = channel.config.url ?? channel.config.email ?? "";
            return failing.has(target)
                ? Effect.fail(new NotifyFailed({ reason: "boom" }))
                : Effect.sync(() => void sent.push({ ...channel, target, notice }));
        },
    });
    return { sent, failing, layer };
};

type Made = ReturnType<typeof createMonitorApp>;
const opened: (Pick<Made, "app" | "db"> & { test?: string })[] = [];
const closeApps = async (keep?: string) => {
    for (const made of opened.filter((m) => m.test !== keep)) {
        opened.splice(opened.indexOf(made), 1);
        await made.app.events?.stop();
        // Brick closes its own pool on stop; the app's promise client is ours to close.
        await made.app.stop();
        await made.db.$client.end();
    }
};
// A hook set here only runs for the file that first imports this module, so every `open` also closes what earlier tests left behind.
afterEach(async () => {
    await closeApps();
    resetGlobalRegistry();
});

/** An account: its session cookie, and calls made as it. */
export interface Account {
    email: string;
    id: string;
    /** The organization every account is made with, and works in. */
    orgId: string;
    cookie: string;
    /** A call that must succeed. */
    call: <T = any>(path: string, body?: unknown, method?: string) => Promise<T>;
    /** A call whose response is returned as it is. */
    raw: (path: string, body?: unknown, method?: string) => Promise<Response>;
}

export async function open(options: Partial<MonitorAppOptions> = {}) {
    const test = (expect as any).getState().currentTestName as string;
    await closeApps(test);
    const databaseUrl = await prepareDatabase();
    const w = world();
    const notifier = fakeNotifier();
    // Fakes need no network; probes and notifications that do are refused unless a test says so.
    const made = createMonitorApp({
        databaseUrl,
        // Closing an app leaves its pool's connections idle, so a small pool keeps a whole run under Postgres's limit.
        maxConnections: 2,
        authSecret: "x".repeat(40),
        baseURL: ORIGIN,
        probe: fakeProbe(w),
        notifier: notifier.layer,
        net: fakeNet({}, () => true),
        dispatch: { timer: false, maxBackoffMs: 1 },
        ...options,
    });
    const send = (path: string, method: string, body?: unknown, headers: HeadersInit = {}) =>
        made.app.handle(
            new Request(`http://localhost${path}`, {
                method,
                headers: { "content-type": "application/json", origin: ORIGIN, ...headers },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            }),
        );
    let n = 0;
    let ip = Math.floor(Math.random() * 60_000);
    /** Sign up a new account and return it. */
    const signUp = async (email = `user${++n}@example.com`): Promise<Account> => {
        // Each sign-up comes from its own address, as separate people's would, so the per-address limit does not trip.
        const response = await send(
            "/api/auth/sign-up/email",
            "POST",
            { email, password: "correct horse battery", name: email.split("@")[0] },
            { "x-forwarded-for": `10.${++ip >> 8}.${ip & 255}.9` },
        );
        if (response.status !== 200)
            throw new Error(`sign-up answered ${response.status}: ${await response.text()}`);
        return account(email, response);
    };
    /** Sign in an existing account (one made by the first-user bootstrap, or by accepting an invitation). */
    const signIn = async (email: string, password: string): Promise<Account> => {
        const response = await send(
            "/api/auth/sign-in/email",
            "POST",
            { email, password },
            { "x-forwarded-for": `10.${++ip >> 8}.${ip & 255}.9` },
        );
        if (response.status !== 200)
            throw new Error(`sign-in answered ${response.status}: ${await response.text()}`);
        return account(email, response);
    };
    const account = async (email: string, response: Response): Promise<Account> => {
        const cookie = response.headers
            .getSetCookie()
            .map((c) => c.split(";")[0])
            .join("; ");
        const { user } = (await response.json()) as { user: { id: string } };
        const raw = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") =>
            send(path, method, body, { cookie });
        const call = async (path: string, body?: unknown, method?: string) => {
            const verb = method ?? (body === undefined ? "GET" : "POST");
            const response = await raw(path, body, verb);
            if (response.status !== 200)
                throw new Error(
                    `${verb} ${path} answered ${response.status}: ${await response.text()}`,
                );
            return response.json() as any;
        };
        const [own] = await (made.db as any)
            .select()
            .from(member)
            .where(eq(member.userId, user.id));
        return { email, id: user.id, orgId: own?.organizationId ?? "", cookie, call, raw };
    };
    const addMonitor = (account: Account, fields: Record<string, unknown> = {}) =>
        account.call<{ id: string }>("/api/uptime/monitor", {
            name: "site",
            url: "https://site.test/",
            ...fields,
        });
    /** Run the delivery of recorded events (and retries) until nothing is pending. */
    const settle = async () => {
        for (let i = 0; i < 20; i++) {
            await made.app.events!.drain();
            const counts = await made.app.events!.counts();
            if (!counts.pending && !counts.claimed) return;
            await new Promise((resolve) => setTimeout(resolve, 3));
        }
        throw new Error("deliveries did not settle");
    };
    const rows = (table: unknown) => (made.db as any).select().from(table);
    const result = { ...made, world: w, notifier, send, signUp, signIn, addMonitor, settle, rows };
    opened.push({ ...result, test });
    return result;
}

export const expectStatus = async (response: Response, status: number) => {
    const text = await response.clone().text();
    expect({
        status: response.status,
        text: response.status === status ? "" : text,
    }).toEqual({ status, text: "" });
};

/** The generated CRUD routes of a resource, called as an account. */
export const crudOf = (account: Account, resource: string) => ({
    create: (body: unknown) => account.raw(`/api/uptime/${resource}`, body),
    list: async (where?: unknown) =>
        (
            (await (
                await account.raw(`/api/uptime/${resource}/query`, where ? { where } : {})
            ).json()) as { items: any[] }
        ).items,
    get: (id: string) => account.raw(`/api/uptime/${resource}/${id}`),
    update: (id: string, data: unknown) =>
        account.raw(`/api/uptime/${resource}/${id}`, { data }, "PATCH"),
    remove: (id: string) => account.raw(`/api/uptime/${resource}/${id}`, undefined, "DELETE"),
});
