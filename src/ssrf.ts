import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { connect, isIP, type Socket } from "node:net";
import type { Duplex, Readable } from "node:stream";
import { connect as tlsConnect } from "node:tls";
import zlib from "node:zlib";
import { timingOf, type Timing } from "../web/shared/timing";

const V4_REFUSED = [
    "0.0.0.0/8",
    "10.0.0.0/8",
    "100.64.0.0/10",
    "127.0.0.0/8",
    "169.254.0.0/16",
    "172.16.0.0/12",
    "192.0.0.0/24",
    "192.0.2.0/24",
    "192.88.99.0/24",
    "192.168.0.0/16",
    "198.18.0.0/15",
    "198.51.100.0/24",
    "203.0.113.0/24",
    "224.0.0.0/4",
    "240.0.0.0/4",
].map((cidr) => {
    const [base, bits] = cidr.split("/") as [string, string];
    return { base: v4Number(base), bits: Number(bits) };
});

function v4Number(address: string): number {
    return address.split(".").reduce((n, part) => n * 256 + Number(part), 0);
}

function refusedV4(address: string): boolean {
    const n = v4Number(address);
    return V4_REFUSED.some(({ base, bits }) => {
        const size = 2 ** (32 - bits);
        return Math.floor(n / size) === Math.floor(base / size);
    });
}

function v6Bytes(address: string): number[] | null {
    let text = address.split("%")[0]!;
    const dotted = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
    if (dotted) {
        const n = v4Number(dotted[1]!);
        text =
            text.slice(0, -dotted[1]!.length) +
            `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
    }
    const halves = text.split("::");
    if (halves.length > 2) return null;
    const read = (part: string) => (part === "" ? [] : part.split(":"));
    const head = read(halves[0]!);
    const tail = halves.length === 2 ? read(halves[1]!) : [];
    const missing = 8 - head.length - tail.length;
    if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
    const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...tail];
    const bytes: number[] = [];
    for (const group of groups) {
        if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
        const value = parseInt(group, 16);
        bytes.push(value >> 8, value & 0xff);
    }
    return bytes.length === 16 ? bytes : null;
}

const prefix = (bytes: number[], hex: number[], bits: number) => {
    for (let i = 0; i < bits; i += 8) {
        const keep = Math.min(8, bits - i);
        const mask = (0xff << (8 - keep)) & 0xff;
        if (((bytes[i / 8]! ^ (hex[i / 8] ?? 0)) & mask) !== 0) return false;
    }
    return true;
};

const dotted = (b: number[]) => b.join(".");

export function isRefusedAddress(address: string): boolean {
    const bare = address.replace(/^\[|\]$/g, "");
    const family = isIP(bare);
    if (family === 4) return refusedV4(bare);
    if (family !== 6) return true;
    const b = v6Bytes(bare);
    if (!b) return true;
    // IPv4 inside IPv6: mapped (::ffff:a.b.c.d), compatible (::a.b.c.d), NAT64 and 6to4.
    if (prefix(b, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff], 96))
        return refusedV4(dotted(b.slice(12)));
    if (prefix(b, [0x00, 0x64, 0xff, 0x9b], 96)) return refusedV4(dotted(b.slice(12)));
    if (prefix(b, [0x20, 0x02], 16)) return refusedV4(dotted(b.slice(2, 6)));
    if (prefix(b, [0], 96)) return true; // ::, ::1 and the deprecated IPv4-compatible range
    return (
        prefix(b, [0xfc], 7) || // unique local
        prefix(b, [0xfe, 0x80], 10) || // link-local
        prefix(b, [0xfe, 0xc0], 10) || // site-local, retired
        prefix(b, [0xff], 8) || // multicast
        prefix(b, [0x20, 0x01, 0x0d, 0xb8], 32) || // documentation
        prefix(b, [0x20, 0x01, 0, 0], 32) || // Teredo
        prefix(b, [0x01], 8) || // discard-only and other reserved space
        prefix(b, [0x00, 0x64, 0xff, 0x9b, 0, 1], 48) // local-use NAT64
    );
}

export interface Net {
    resolve(host: string): Promise<string[]>;
    allowed(address: string): boolean;
}

export const defaultNet = (
    allowPrivate = process.env.UPTIME_ALLOW_PRIVATE_TARGETS === "1",
): Net => ({
    resolve: async (host) =>
        (await lookup(host, { all: true, verbatim: true })).map((a) => a.address),
    allowed: allowPrivate ? () => true : (address) => !isRefusedAddress(address),
});

export class TargetRefused extends Error {
    override name = "TargetRefused";
}

const REFUSED = "that address is private or reserved, so it cannot be monitored";

const bare = (host: string) => host.replace(/^\[|\]$/g, "");

const looksInternal = (host: string) => {
    const name = bare(host).toLowerCase().replace(/\.$/, "");
    return (
        !isIP(name) &&
        (!name.includes(".") ||
            /\.(localhost|local|internal|localdomain|lan|home|corp)$/.test(name))
    );
};

export async function resolveAllowed(net: Net, host: string): Promise<string[]> {
    const name = bare(host);
    const addresses = isIP(name) ? [name] : await net.resolve(name);
    if (addresses.length === 0) throw new Error(`${name} did not resolve`);
    if (!addresses.every((address) => net.allowed(address))) throw new TargetRefused(REFUSED);
    return addresses;
}

const NEXT_ADDRESS_MS = 250;
// shortcut: only the first 8, so that one name cannot make one check open hundreds of connections.
const MAX_ADDRESSES = 8;

/** Takes the two IP families in turn: resolvers often list every IPv6 address before the first IPv4 one. */
const alternateFamilies = (addresses: string[]) => {
    const family = isIP(addresses[0]!);
    const same = addresses.filter((address) => isIP(address) === family);
    const other = addresses.filter((address) => isIP(address) !== family);
    return addresses.flatMap((_, i) => [...same.slice(i, i + 1), ...other.slice(i, i + 1)]);
};

/**
 * Runs `attempt` on the checked addresses of a host until one succeeds. The next starts when the one before fails or is
 * slow. A slow one is not given up, as `net.connect`'s own address selection would do. All have started by half of
 * `limitMs`, so that the last one has time to answer.
 */
export async function firstAddress<A>(
    net: Net,
    host: string,
    limitMs: number,
    signal: AbortSignal,
    attempt: (address: string, signal: AbortSignal) => Promise<A>,
): Promise<A> {
    const addresses = alternateFamilies(await resolveAllowed(net, host)).slice(0, MAX_ADDRESSES);
    const step = Math.min(NEXT_ADDRESS_MS, limitMs / 2 / addresses.length);
    signal.throwIfAborted();
    const stops = addresses.map(() => new AbortController());
    const stop = (winner?: number) =>
        stops.forEach((s, i) => i !== winner && s.abort(signal.reason));
    const expired = () => stop();
    signal.addEventListener("abort", expired);
    let turn: Promise<unknown> = Promise.resolve();
    const attempts = addresses.map((address, i) => {
        const mine = turn.then(() => {
            stops[i]!.signal.throwIfAborted();
            return attempt(address, stops[i]!.signal);
        });
        turn = turn.then(() => Promise.race([mine.catch(() => {}), Bun.sleep(step)]));
        return mine.then((value) => ({ value, i }));
    });
    try {
        const won = await Promise.any(attempts);
        stop(won.i);
        return won.value;
    } catch (error) {
        throw (error as AggregateError).errors[0];
    } finally {
        signal.removeEventListener("abort", expired);
    }
}

export const openSocket = (
    net: Net,
    host: string,
    port: number,
    limitMs: number,
    signal: AbortSignal,
) =>
    firstAddress(net, host, limitMs, signal, (address, stopped) => {
        const started = performance.now();
        const socket = connect({ host: address, port });
        stopped.addEventListener("abort", () => socket.destroy(stopped.reason));
        return new Promise<{ socket: Socket; ms: number }>((resolve, reject) => {
            socket.once("connect", () => resolve({ socket, ms: performance.now() - started }));
            socket.on("error", reject);
        });
    });

export async function refuseTarget(
    net: Net,
    host: string,
    url?: string,
    protocols: string[] = ["http:", "https:"],
): Promise<string | null> {
    if (url !== undefined) {
        try {
            if (!protocols.includes(new URL(url).protocol))
                return `Only ${protocols.map((p) => p.slice(0, -1)).join(" and ")} addresses can be monitored`;
        } catch {
            return "That is not a valid URL";
        }
    }
    if (host !== "" && looksInternal(host) && !net.allowed("127.0.0.1")) return REFUSED;
    try {
        await resolveAllowed(net, host);
    } catch (error) {
        if (error instanceof TargetRefused) return REFUSED;
    }
    return null;
}

export const MAX_BODY = 1024 * 1024;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** How long the body of a refusal may take. It only says how long to wait, and its header may too. */
const REFUSAL_BODY_MS = 2000;

export interface RequestOptions {
    method?: string;
    body?: string;
    headers?: Record<string, string>;
    /** A function decides by the status. */
    readBody?: boolean | ((status: number) => boolean);
    maxBody?: number;
    redirects?: number;
    ignoreTls?: boolean;
    signal?: AbortSignal;
    /** How long `signal` leaves, so that every address of the name gets its turn. */
    limitMs?: number;
    /** The connection was there, and the request is on its way. */
    onSent?: () => void;
}
export interface Answer {
    status: number;
    body: string;
    latencyMs: number;
    timing: Timing | null;
    retryAfter?: string;
}

type Seen = { status: number; body: string; location?: string; retryAfter?: string };
type Spend = (part: keyof Timing, ms: number) => void;

/** The part that has just ended. */
type Lap = (part: keyof Timing) => void;

/** A new connection to the server of `url`, for `createConnection`: `node:http` would drop a slow first address. */
export async function connectTo(
    net: Net,
    url: URL,
    {
        ignoreTls,
        limitMs,
        signal,
        headers = {},
    }: Pick<RequestOptions, "ignoreTls" | "headers"> & { limitMs: number; signal: AbortSignal },
    lap: Lap,
): Promise<Socket> {
    const host = bare(url.hostname);
    const secure = url.protocol === "https:";
    // A Host header of the monitor's own also names the site in TLS, or an address shared by many shows another's certificate.
    const written = Object.entries(headers).find(([name]) => name.toLowerCase() === "host")?.[1];
    const site = bare(/^(\[.*?\]|[^:]*)/.exec(written ?? "")![0]) || host;
    const timed: Net = {
        allowed: net.allowed,
        resolve: async (name) => {
            const addresses = await net.resolve(name);
            lap("dnsMs");
            return addresses;
        },
    };
    const port = Number(url.port) || (secure ? 443 : 80);
    const { socket } = await openSocket(timed, host, port, limitMs, signal);
    lap("connectMs");
    if (!secure) return socket;
    return new Promise((resolve, reject) => {
        const encrypted = tlsConnect({
            socket,
            host,
            servername: isIP(site) ? "" : site,
            // The "ignore TLS errors" option of a monitor.
            // codeql[js/disabling-certificate-validation]
            rejectUnauthorized: !ignoreTls,
        });
        signal.addEventListener("abort", () => encrypted.destroy(signal.reason));
        encrypted.once("secureConnect", () => {
            lap("tlsMs");
            resolve(encrypted);
        });
        encrypted.on("error", reject);
        encrypted.once("close", () => {
            socket.destroy();
            reject(new Error("the server closed the connection during the TLS handshake"));
        });
    });
}

/** The options of a request to `url` over the connection that `connectTo` made. */
export const requestOver = (socket: Duplex, url: URL) => ({
    hostname: bare(url.hostname),
    port: url.port || undefined,
    // Without an agent, node:http takes 80 for both, and would write it into the Host header.
    defaultPort: url.protocol === "https:" ? 443 : 80,
    path: url.pathname + url.search,
    createConnection: () => socket,
});

async function once(net: Net, url: URL, options: RequestOptions, spend: Spend) {
    const { signal = new AbortController().signal, limitMs = 10_000, ignoreTls, headers } = options;
    let mark = performance.now();
    const lap: Lap = (part) => {
        const now = performance.now();
        spend(part, now - mark);
        mark = now;
    };
    const socket = await connectTo(net, url, { ignoreTls, limitMs, signal, headers }, lap);
    const seen = new Promise<Seen>((resolve, reject) => {
        const lib = url.protocol === "https:" ? https : http;
        const cap = options.maxBody ?? MAX_BODY;
        const request = lib.request(
            {
                ...requestOver(socket, url),
                method: options.method ?? "GET",
                headers: {
                    "user-agent": "wakebird/1.0",
                    "accept-encoding": "gzip, deflate, br",
                    ...(options.body === undefined
                        ? {}
                        : { "content-length": String(Buffer.byteLength(options.body)) }),
                    ...options.headers,
                },
                signal,
            },
            (response) => {
                lap("waitMs");
                const status = response.statusCode ?? 0;
                const { location, "retry-after": retryAfter } = response.headers;
                if (REDIRECTS.has(status) && location) {
                    response.destroy();
                    return resolve({ status, body: "", location });
                }
                const { readBody } = options;
                if (!(typeof readBody === "function" ? readBody(status) : readBody)) {
                    response.destroy();
                    return resolve({ status, body: "", retryAfter });
                }
                const encoding = String(response.headers["content-encoding"] ?? "");
                const stream: Readable = /gzip/.test(encoding)
                    ? response.pipe(zlib.createGunzip())
                    : encoding === "deflate"
                      ? response.pipe(zlib.createInflate())
                      : encoding === "br"
                        ? response.pipe(zlib.createBrotliDecompress())
                        : response;
                const chunks: Buffer[] = [];
                let size = 0;
                let done = false;
                const finish = (error?: Error) => {
                    if (done) return;
                    done = true;
                    response.destroy();
                    stream.destroy();
                    // The body of a refusal is an extra: when it cannot be read, the status still counts.
                    const extra = typeof readBody === "function" && status === 429;
                    if (error && !extra) return reject(error);
                    lap("downloadMs");
                    resolve({
                        status,
                        body: Buffer.concat(chunks).subarray(0, cap).toString("utf8"),
                        retryAfter,
                    });
                };
                if (status === 429 && typeof readBody === "function")
                    setTimeout(finish, REFUSAL_BODY_MS).unref();
                stream.on("data", (chunk: Buffer) => {
                    chunks.push(chunk);
                    size += chunk.length;
                    if (size >= cap) finish();
                });
                stream.on("end", () => finish());
                stream.on("error", (error) => finish(error));
            },
        );
        request.on("error", reject);
        request.end(options.body);
        options.onSent?.();
    });
    return seen.finally(() => socket.destroy());
}

export async function guardedRequest(
    net: Net,
    target: string,
    options: RequestOptions = {},
): Promise<Answer> {
    const started = performance.now();
    let url = new URL(target);
    const limit = options.redirects ?? 0;
    const spent: Partial<Record<keyof Timing, number>> = {};
    const spend: Spend = (part, ms) => (spent[part] = (spent[part] ?? 0) + ms);
    const answer = (status: number, body: string, retryAfter?: string): Answer => ({
        ...(retryAfter === undefined ? {} : { retryAfter }),
        status,
        body,
        latencyMs: Math.round(performance.now() - started),
        timing: timingOf((part) => spent[part]),
    });
    for (let hop = 0; ; hop++) {
        if (url.protocol !== "http:" && url.protocol !== "https:")
            throw new TargetRefused("only http and https addresses can be monitored");
        // Checked before connecting too, so an address literal is refused without a socket.
        const asked = performance.now();
        await resolveAllowed(net, url.hostname);
        // The connection asks again and checks again, so both count as DNS.
        if (!isIP(bare(url.hostname))) spend("dnsMs", performance.now() - asked);
        const seen = await once(net, url, options, spend);
        if (seen.location === undefined) return answer(seen.status, seen.body, seen.retryAfter);
        if (hop >= limit) {
            if (limit > 0) throw new Error("too many redirects");
            return answer(seen.status, "");
        }
        const next = new URL(seen.location, url);
        if (next.origin !== url.origin)
            options = { ...options, headers: undefined, body: undefined };
        url = next;
    }
}
