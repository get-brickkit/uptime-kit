import { Resolver } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { Context, Data, Effect, Layer } from "effect";
import { DAY_MS, errorMessage } from "./logic";
import { guardedRequest, lookupVia, resolveAllowed, TargetRefused, type Net } from "./ssrf";

/** A probe could not get an answer: it was refused, it timed out, or the peer sent nothing usable. */
export class ProbeFailed extends Data.TaggedError("ProbeFailed")<{
    readonly reason: string;
}> {}

export interface HttpTarget {
    url: string;
    timeoutMs: number;
    /** Read the body too, for a keyword or JSON check. */
    wantBody: boolean;
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    ignoreTls?: boolean;
    /** Follow redirects (a few); otherwise the redirect itself is the answer. */
    followRedirects?: boolean;
}
export interface PingTarget {
    host: string;
    timeoutMs: number;
}
export interface DnsTarget {
    host: string;
    type: string;
    /** A resolver address; empty is the system's. */
    server: string;
    timeoutMs: number;
}
export interface WebSocketTarget {
    url: string;
    timeoutMs: number;
    ignoreTls?: boolean;
}
export interface HostTarget {
    host: string;
    port: number;
    timeoutMs: number;
}
/** What came back from one attempt. `latencyMs` times that attempt alone. */
export interface HttpObservation {
    status: number;
    body: string;
    latencyMs: number;
}
export interface TcpObservation {
    latencyMs: number;
}
export interface DnsObservation {
    /** One line per record: `10 mail.example.com` for MX. */
    records: string[];
    latencyMs: number;
}
export interface CertObservation {
    daysLeft: number;
    latencyMs: number;
}

/**
 * What the app needs from the network: one method per monitor type. A probe
 * reports what it saw and judges nothing; `src/check.ts` decides whether that is up.
 * Tests swap the layer for a fake, so they need no network.
 */
export class Probe extends Context.Service<
    Probe,
    {
        readonly http: (target: HttpTarget) => Effect.Effect<HttpObservation, ProbeFailed>;
        readonly tcp: (target: HostTarget) => Effect.Effect<TcpObservation, ProbeFailed>;
        readonly cert: (target: HostTarget) => Effect.Effect<CertObservation, ProbeFailed>;
        readonly ping: (target: PingTarget) => Effect.Effect<TcpObservation, ProbeFailed>;
        readonly dns: (target: DnsTarget) => Effect.Effect<DnsObservation, ProbeFailed>;
        readonly websocket: (target: WebSocketTarget) => Effect.Effect<TcpObservation, ProbeFailed>;
    }
>()("Probe") {}

/**
 * Run one attempt as an Effect that fails with `ProbeFailed`, however it ends:
 * an error, or the timeout, which also aborts the attempt through its signal.
 */
const attempt = <A>(timeoutMs: number, run: (signal: AbortSignal) => Promise<A>) =>
    Effect.tryPromise({
        try: run,
        catch: (cause) => new ProbeFailed({ reason: errorMessage(cause) }),
    }).pipe(
        Effect.timeout(timeoutMs),
        Effect.catchTag("TimeoutError", () =>
            Effect.fail(new ProbeFailed({ reason: `timed out after ${timeoutMs / 1000}s` })),
        ),
    );

const elapsed = (started: number) => Math.round(performance.now() - started);

/** The probes that go out over the network. Every connection goes only to an address `net` allows. */
export const probeLayer = (net: Net) =>
    Layer.succeed(Probe, {
        http: ({ url, timeoutMs, wantBody, method, headers, body, ignoreTls, followRedirects }) =>
            attempt(timeoutMs, async (signal) => {
                const answer = await guardedRequest(net, url, {
                    method,
                    headers,
                    body: body || undefined,
                    ignoreTls,
                    readBody: wantBody,
                    redirects: followRedirects === false ? 0 : 5,
                    signal,
                });
                return {
                    status: answer.status,
                    body: answer.body,
                    latencyMs: answer.latencyMs,
                };
            }),

        tcp: ({ host, port, timeoutMs }) =>
            attempt(timeoutMs, async () => {
                const [address] = await resolveAllowed(net, host);
                const started = performance.now();
                // A connect that outlives the timeout still ends its socket at once, so none is left open.
                const socket = await Bun.connect({
                    hostname: address!,
                    port,
                    socket: { data() {} },
                });
                const latencyMs = elapsed(started);
                socket.end();
                return { latencyMs };
            }),

        ping: ({ host, timeoutMs }) =>
            attempt(timeoutMs, async (signal) => {
                // The address that passed the check is the one pinged. It is never an option to the binary.
                const [address] = await resolveAllowed(net, host);
                const wait = String(Math.max(1, Math.ceil(timeoutMs / 1000)));
                const argv =
                    process.platform === "linux"
                        ? ["ping", "-c", "1", "-n", "-W", wait, address!]
                        : ["ping", "-c", "1", "-n", address!];
                const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "ignore", signal });
                const [out, code] = await Promise.all([
                    new Response(proc.stdout).text(),
                    proc.exited,
                ]);
                const time = /time[=<]([\d.]+)\s*ms/.exec(out);
                if (code !== 0 || !time) throw new Error("no reply to ping");
                return { latencyMs: Math.round(Number(time[1])) };
            }),

        dns: ({ host, type, server, timeoutMs }) =>
            attempt(timeoutMs, async () => {
                const resolver = new Resolver({ timeout: timeoutMs, tries: 1 });
                if (server !== "") {
                    // The resolver is connected to, so it is held to the same address rule as any target.
                    if (!isIP(bare(server)) || !net.allowed(bare(server)))
                        throw new TargetRefused("that resolver is private or reserved");
                    resolver.setServers([server]);
                }
                const started = performance.now();
                const records = await lookupRecords(resolver, host, type);
                return { records, latencyMs: elapsed(started) };
            }),

        websocket: ({ url, timeoutMs, ignoreTls }) =>
            attempt(timeoutMs, async (signal) => {
                if (!/^wss?:/i.test(url)) throw new TargetRefused("only ws and wss addresses");
                const target = new URL(url.replace(/^ws/i, "http"));
                // The socket's lookup is skipped for an address literal, so it is checked here.
                await resolveAllowed(net, target.hostname);
                return new Promise<TcpObservation>((resolve, reject) => {
                    const started = performance.now();
                    const lib = target.protocol === "https:" ? https : http;
                    const request = lib.request({
                        hostname: bare(target.hostname),
                        port: target.port || undefined,
                        path: target.pathname + target.search,
                        headers: {
                            connection: "Upgrade",
                            upgrade: "websocket",
                            "sec-websocket-version": "13",
                            "sec-websocket-key": Buffer.from(
                                crypto.getRandomValues(new Uint8Array(16)),
                            ).toString("base64"),
                        },
                        // Resolved here, so the address checked is the address connected to.
                        lookup: lookupVia(net) as never,
                        ...(ignoreTls ? { rejectUnauthorized: false } : {}),
                        signal,
                    });
                    request.on("upgrade", (_response, socket) => {
                        socket.destroy();
                        resolve({ latencyMs: elapsed(started) });
                    });
                    request.on("response", (response) => {
                        response.destroy();
                        reject(new Error(`no upgrade: status ${response.statusCode}`));
                    });
                    request.on("error", reject);
                    request.end();
                });
            }),

        cert: ({ host, port, timeoutMs }) =>
            attempt(timeoutMs, async (signal) => {
                const [address] = await resolveAllowed(net, host);
                return new Promise<CertObservation>((resolve, reject) => {
                    const started = performance.now();
                    // An expired or untrusted certificate must still be read, to report its days left.
                    const socket = tlsConnect(
                        {
                            host: address!,
                            port,
                            servername: isIP(bare(host)) ? undefined : host,
                            rejectUnauthorized: false,
                        },
                        () => {
                            const { valid_to } = socket.getPeerCertificate();
                            const latencyMs = elapsed(started);
                            socket.end();
                            const expires = Date.parse(valid_to ?? "");
                            if (Number.isNaN(expires))
                                return reject(new Error("no certificate presented"));
                            resolve({
                                daysLeft: Math.floor((expires - Date.now()) / DAY_MS),
                                latencyMs,
                            });
                        },
                    );
                    socket.on("error", reject);
                    signal.addEventListener("abort", () => socket.destroy());
                });
            }),
    });

const bare = (host: string) => host.replace(/^\[|\]$/g, "");

const lookupRecords = async (resolver: Resolver, host: string, type: string): Promise<string[]> => {
    switch (type) {
        case "A":
            return resolver.resolve4(host);
        case "AAAA":
            return resolver.resolve6(host);
        case "CNAME":
            return resolver.resolveCname(host);
        case "NS":
            return resolver.resolveNs(host);
        case "MX":
            return (await resolver.resolveMx(host)).map((r) => `${r.priority} ${r.exchange}`);
        case "TXT":
            return (await resolver.resolveTxt(host)).map((chunks) => chunks.join(""));
        default:
            throw new Error(`unsupported record type ${type}`);
    }
};
