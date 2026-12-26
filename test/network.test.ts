import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { createServer as createTlsServer } from "node:tls";
import { Duplex } from "node:stream";
import { Effect, Layer } from "effect";
import Mail from "nodemailer/lib/mailer";
import SMTPTransport from "nodemailer/lib/smtp-transport";
import { createMailer } from "../src/mail";
import { Mailer, Notifier, NotifyFailed, notifierLayer, type Notice } from "../src/notify";
import { Probe, probeLayer } from "../src/probe";
import {
    MAX_BODY,
    defaultNet,
    firstAddress,
    isRefusedAddress,
    refuseTarget,
    requestOver,
    resolveAllowed,
} from "../src/ssrf";
import { fakeNet } from "./helpers";
import { itNeedsPing } from "./ping";

const probe = <A>(
    net: ReturnType<typeof defaultNet>,
    use: (p: Probe["Service"]) => Effect.Effect<A, any>,
) =>
    Effect.runPromise(
        Effect.gen(function* () {
            return yield* use(yield* Probe);
        }).pipe(Effect.provide(probeLayer(net)), Effect.result),
    );

const open = defaultNet(true);
const hosted = defaultNet(false);

const deadFirst = (dead: string) => fakeNet({ "two.test": [dead, "127.0.0.1"] }, () => true);

const servers: { stop(close?: boolean): unknown }[] = [];
afterAll(() => servers.forEach((s) => s.stop(true)));
const serve = (fetch: (request: Request) => Response | Promise<Response>) => {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch });
    servers.push(server);
    return server;
};

describe("which addresses are refused", () => {
    it.each([
        "0.0.0.0",
        "10.1.2.3",
        "100.64.0.1",
        "100.127.255.255",
        "127.0.0.1",
        "127.1.1.1",
        "169.254.169.254",
        "172.16.0.1",
        "172.31.255.255",
        "192.168.1.1",
        "198.18.0.1",
        "224.0.0.1",
        "255.255.255.255",
        "::",
        "::1",
        "[::1]",
        "fc00::1",
        "fd12:3456::1",
        "fe80::1",
        "ff02::1",
        "::ffff:127.0.0.1",
        "::ffff:7f00:1",
        "::ffff:169.254.169.254",
        "64:ff9b::a9fe:a9fe",
        "2002:7f00:1::1",
        "2001:db8::1",
        "not an address",
    ])("refuses %s", (address) => {
        expect(isRefusedAddress(address)).toBe(true);
    });

    it.each([
        "8.8.8.8",
        "93.184.216.34",
        "172.15.255.255",
        "172.32.0.1",
        "100.63.255.255",
        "100.128.0.1",
        "192.169.0.1",
        "2606:4700:4700::1111",
        "2001:4860:4860::8888",
        "::ffff:8.8.8.8",
        "64:ff9b::808:808",
    ])("allows %s", (address) => {
        expect(isRefusedAddress(address)).toBe(false);
    });

    it("refuses a name that resolves to one, even among public answers", async () => {
        const net = fakeNet(
            { "mixed.test": ["93.184.216.34", "10.0.0.5"] },
            (a) => !isRefusedAddress(a),
        );
        await expect(resolveAllowed(net, "mixed.test")).rejects.toThrow(/private or reserved/);
        expect(
            await resolveAllowed(
                fakeNet({ "ok.test": ["93.184.216.34"] }, (a) => !isRefusedAddress(a)),
                "ok.test",
            ),
        ).toEqual(["93.184.216.34"]);
    });

    it("refuses at write time: scheme, literal and resolving names, and lets an unknown name pass", async () => {
        const net = fakeNet({ "internal.test": ["10.0.0.5"] }, (a) => !isRefusedAddress(a));
        expect(await refuseTarget(net, "127.0.0.1", "http://127.0.0.1/")).toMatch(
            /private or reserved/,
        );
        expect(
            await refuseTarget(net, "169.254.169.254", "http://169.254.169.254/latest/meta-data/"),
        ).toMatch(/private or reserved/);
        expect(await refuseTarget(net, "internal.test", "https://internal.test/")).toMatch(
            /private or reserved/,
        );
        for (const name of ["localhost", "redis", "db.internal", "printer.local", "app.localhost"])
            expect(await refuseTarget(net, name, `http://${name}/`)).toMatch(/private or reserved/);
        expect(await refuseTarget(defaultNet(true), "redis", "http://redis/")).toBeNull();
        expect(await refuseTarget(net, "x", "file:///etc/passwd")).toMatch(/Only http and https/);
        expect(await refuseTarget(net, "x", "ftp://x.test/")).toMatch(/Only http and https/);
        expect(await refuseTarget(net, "x", "not a url")).toMatch(/not a valid URL/);
        expect(
            await refuseTarget(net, "not-live-yet.test", "https://not-live-yet.test/"),
        ).toBeNull();
        expect(await refuseTarget(defaultNet(true), "127.0.0.1", "http://127.0.0.1/")).toBeNull();
    });

    it("is lifted as a whole by the self-hosting switch", () => {
        process.env.UPTIME_ALLOW_PRIVATE_TARGETS = "1";
        try {
            expect(defaultNet().allowed("127.0.0.1")).toBe(true);
        } finally {
            delete process.env.UPTIME_ALLOW_PRIVATE_TARGETS;
        }
        expect(defaultNet().allowed("127.0.0.1")).toBe(false);
    });
});

describe("http probe", () => {
    it("reads the status and body of a real server, and times only the attempt", async () => {
        const server = serve(() => new Response("hello keyword", { status: 201 }));
        const result = await probe(open, (p) =>
            p.http({ url: `http://127.0.0.1:${server.port}/`, timeoutMs: 2000, wantBody: true }),
        );
        expect(result).toMatchObject({
            _tag: "Success",
            success: { status: 201, body: "hello keyword" },
        });
        expect((result as any).success.latencyMs).toBeLessThan(1000);
    });

    it("drops the body unless a keyword needs it", async () => {
        const server = serve(() => new Response("body"));
        const result = await probe(open, (p) =>
            p.http({ url: `http://127.0.0.1:${server.port}/`, timeoutMs: 2000, wantBody: false }),
        );
        expect((result as any).success).toMatchObject({ status: 200, body: "" });
    });

    it("fails with a reason when the port is closed, and when the answer is too slow", async () => {
        const closed = serve(() => new Response("x"));
        const port = closed.port;
        closed.stop(true);
        const refused = await probe(open, (p) =>
            p.http({ url: `http://127.0.0.1:${port}/`, timeoutMs: 2000, wantBody: false }),
        );
        expect(refused._tag).toBe("Failure");
        const slow = serve(async () => {
            await Bun.sleep(600);
            return new Response("late");
        });
        const late = await probe(open, (p) =>
            p.http({ url: `http://127.0.0.1:${slow.port}/`, timeoutMs: 100, wantBody: false }),
        );
        expect(String((late as any).failure.reason)).toBe("timed out after 0.1s");
    });

    it("follows redirects, up to a limit", async () => {
        const server = serve((request) => {
            const { pathname } = new URL(request.url);
            if (pathname === "/final") return new Response("arrived");
            if (pathname === "/loop")
                return new Response(null, { status: 302, headers: { location: "/loop" } });
            return new Response(null, { status: 302, headers: { location: "/final" } });
        });
        const base = `http://127.0.0.1:${server.port}`;
        const ok = await probe(open, (p) =>
            p.http({ url: `${base}/start`, timeoutMs: 2000, wantBody: true }),
        );
        expect((ok as any).success).toMatchObject({ status: 200, body: "arrived" });
        const loop = await probe(open, (p) =>
            p.http({ url: `${base}/loop`, timeoutMs: 2000, wantBody: false }),
        );
        expect(String((loop as any).failure.reason)).toBe("too many redirects");
    });

    it("reads at most 1 MB of a body, even a compressed one that inflates past it", async () => {
        const big = "a".repeat(3 * MAX_BODY) + "NEEDLE";
        const plain = serve(() => new Response(big));
        const zipped = serve(
            () => new Response(Bun.gzipSync(big), { headers: { "content-encoding": "gzip" } }),
        );
        for (const server of [plain, zipped]) {
            const result = await probe(open, (p) =>
                p.http({
                    url: `http://127.0.0.1:${server.port}/`,
                    timeoutMs: 5000,
                    wantBody: true,
                }),
            );
            const body = (result as any).success.body as string;
            expect(body.length).toBeLessThanOrEqual(MAX_BODY);
            expect(body).not.toContain("NEEDLE");
        }
    });
});

describe("the Host header", () => {
    it.each([
        ["http://site.test/", "site.test"],
        ["https://site.test/", "site.test"],
        ["https://site.test:443/", "site.test"],
        ["http://site.test:443/", "site.test:443"],
        ["https://site.test:8443/", "site.test:8443"],
        ["https://[2606:4700::1]/", "[2606:4700::1]"],
    ])("of %s is %s", async (address, host) => {
        const url = new URL(address);
        const head = await new Promise<string>((resolve) => {
            const socket = new Duplex({
                read() {},
                write: (chunk, _encoding, done) => (resolve(String(chunk)), done()),
            });
            (url.protocol === "https:" ? https : http).request(requestOver(socket, url)).end();
        });
        expect(/^host: (.*)\r$/im.exec(head)?.[1]).toBe(host);
    });
});

describe("http probe against a hosted install: nothing private is reached", () => {
    it("refuses loopback addresses, literal or by name, without sending a request", async () => {
        let seen = 0;
        const server = serve(() => (seen++, new Response("secret")));
        for (const url of [
            `http://127.0.0.1:${server.port}/`,
            `http://localhost:${server.port}/`,
            `http://[::1]:${server.port}/`,
            `http://0x7f.1:${server.port}/`,
            `http://2130706433:${server.port}/`,
        ]) {
            const result = await probe(hosted, (p) =>
                p.http({ url, timeoutMs: 2000, wantBody: true }),
            );
            expect(result._tag).toBe("Failure");
        }
        const one = await probe(hosted, (p) =>
            p.http({ url: `http://127.0.0.1:${server.port}/`, timeoutMs: 2000, wantBody: true }),
        );
        expect(String((one as any).failure.reason)).toMatch(/private or reserved/);
        expect(seen).toBe(0);
    });

    it("refuses a name that answers with a public address once and a private one when connecting (DNS rebinding)", async () => {
        let seen = 0;
        const server = serve(() => (seen++, new Response("secret")));
        let calls = 0;
        const net = {
            resolve: async () => (++calls === 1 ? ["93.184.216.34"] : ["127.0.0.1"]),
            allowed: hosted.allowed,
        };
        const result = await probe(net, (p) =>
            p.http({ url: `http://rebind.test:${server.port}/`, timeoutMs: 2000, wantBody: true }),
        );
        expect(String((result as any).failure.reason)).toMatch(/private or reserved/);
        expect(calls).toBeGreaterThanOrEqual(2);
        expect(seen).toBe(0);
    });

    it("does not follow a redirect to an address it refuses, the metadata address included", async () => {
        const net = fakeNet(
            { "first.test": ["127.0.0.1"], "second.test": ["169.254.169.254"] },
            (address) => address === "127.0.0.1",
        );
        for (const location of [
            "http://169.254.169.254/latest/meta-data/",
            "http://second.test/latest/meta-data/",
            "http://[::ffff:a9fe:a9fe]/",
            "file:///etc/passwd",
        ]) {
            const server = serve(() => new Response(null, { status: 302, headers: { location } }));
            const result = await probe(net, (p) =>
                p.http({
                    url: `http://first.test:${server.port}/`,
                    timeoutMs: 2000,
                    wantBody: true,
                }),
            );
            expect(result._tag).toBe("Failure");
            expect(String((result as any).failure.reason)).toMatch(
                /private or reserved|only http and https/,
            );
        }
    });

    it("refuses non-http schemes", async () => {
        const result = await probe(open, (p) =>
            p.http({ url: "file:///etc/passwd", timeoutMs: 1000, wantBody: true }),
        );
        expect(String((result as any).failure.reason)).toMatch(/only http and https/);
    });
});

const parts = async (
    url: string,
    { net = open, wantBody = false }: { net?: typeof open; wantBody?: boolean } = {},
) => {
    const result = await probe(net, (p) => p.http({ url, timeoutMs: 3000, wantBody }));
    const { latencyMs, timing } = (result as any).success;
    const sum = Object.values(timing).reduce<number>((a, b) => a + ((b as number) ?? 0), 0);
    expect(sum).toBeLessThanOrEqual(latencyMs);
    return { ...timing, latencyMs };
};

/**
 * Connecting and waiting do not hold what the test itself held the check up for. Compared with the whole check, and
 * not with a fixed limit, which a busy machine goes over. Each time is rounded on its own.
 */
const expectWithout = (
    timing: { connectMs: number; waitMs: number; latencyMs: number },
    heldMs: number,
) => expect(timing.connectMs + timing.waitMs).toBeLessThanOrEqual(timing.latencyMs - heldMs + 3);

describe("where an http check spends its time", () => {
    it("has no DNS or TLS for a plain request to an address, and a download only when the body is read", async () => {
        const server = serve(async () => {
            await Bun.sleep(100);
            return new Response(
                new ReadableStream({
                    async start(body) {
                        body.enqueue("first ");
                        await Bun.sleep(100);
                        body.enqueue("last");
                        body.close();
                    },
                }),
            );
        });
        const url = `http://127.0.0.1:${server.port}/`;
        const unread = await parts(url);
        expect(unread).toMatchObject({ dnsMs: null, tlsMs: null, downloadMs: null });
        expect(unread.connectMs).toBeGreaterThanOrEqual(0);
        expect(unread.waitMs).toBeGreaterThanOrEqual(80);
        const read = await parts(url, { wantBody: true });
        expect(read.downloadMs).toBeGreaterThanOrEqual(80);
    });

    it("counts a slow resolver as DNS, not as connecting or waiting", async () => {
        const server = serve(() => new Response("ok"));
        let sleptMs = 0;
        const net = {
            resolve: async () => {
                const started = performance.now();
                await Bun.sleep(100);
                // The check looks the name up twice: once to judge it, and once to connect.
                sleptMs += performance.now() - started;
                return ["127.0.0.1"];
            },
            allowed: () => true,
        };
        const timing = await parts(`http://slow.test:${server.port}/`, { net });
        expect(timing.dnsMs).toBeGreaterThanOrEqual(80);
        expectWithout(timing, sleptMs);
    });

    it("adds up the parts of every redirect hop", async () => {
        const server = serve(async (request) => {
            await Bun.sleep(80);
            return new URL(request.url).pathname === "/final"
                ? new Response("arrived")
                : new Response(null, { status: 302, headers: { location: "/final" } });
        });
        const timing = await parts(`http://127.0.0.1:${server.port}/start`);
        expect(timing.waitMs).toBeGreaterThanOrEqual(140);
    });

    it("opens a new connection for each check, so DNS and connect are never skipped", async () => {
        let connections = 0;
        const server = Bun.listen({
            port: 0,
            hostname: "127.0.0.1",
            socket: {
                open: () => void connections++,
                data: (socket) =>
                    void socket.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"),
            },
        });
        servers.push(server);
        const url = `http://127.0.0.1:${server.port}/`;
        for (let i = 0; i < 3; i++)
            expect((await parts(url, { wantBody: true })).connectMs).not.toBeNull();
        expect(connections).toBe(3);
    });
});

describe("tcp probe", () => {
    it("connects to a real listening socket, and fails against a closed port", async () => {
        const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
        const up = await probe(open, (p) =>
            p.tcp({ host: "127.0.0.1", port: listener.port, timeoutMs: 2000 }),
        );
        expect(up._tag).toBe("Success");
        expect((up as any).success.latencyMs).toBeGreaterThanOrEqual(0);
        const port = listener.port;
        listener.stop(true);
        const down = await probe(open, (p) => p.tcp({ host: "127.0.0.1", port, timeoutMs: 2000 }));
        expect(down._tag).toBe("Failure");
    });

    it("refuses a private host on a hosted install, by address or by name", async () => {
        const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
        for (const host of ["127.0.0.1", "localhost", "169.254.169.254", "10.0.0.1"]) {
            const result = await probe(hosted, (p) =>
                p.tcp({ host, port: listener.port, timeoutMs: 1000 }),
            );
            expect(String((result as any).failure.reason)).toMatch(/private or reserved/);
        }
        listener.stop(true);
    });
});

describe("cert probe", () => {
    const dir = mkdtempSync(join(tmpdir(), "uptime-cert-"));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const made = spawnSync("openssl", [
        "req",
        "-x509",
        // Not RSA: finding its primes can hold this process up for seconds.
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-keyout",
        join(dir, "k.pem"),
        "-out",
        join(dir, "c.pem"),
        "-days",
        "40",
        "-subj",
        "/CN=localhost",
    ]);

    it.skipIf(made.status !== 0)(
        "reads the days left from the certificate a server presents",
        async () => {
            const server = Bun.serve({
                port: 0,
                hostname: "127.0.0.1",
                tls: {
                    key: readFileSync(join(dir, "k.pem"), "utf8"),
                    cert: readFileSync(join(dir, "c.pem"), "utf8"),
                },
                fetch: () => new Response("secure"),
            });
            servers.push(server);
            const result = await probe(open, (p) =>
                p.cert({ host: "127.0.0.1", port: server.port!, timeoutMs: 3000 }),
            );
            const days = (result as any).success.daysLeft as number;
            expect(days).toBeGreaterThanOrEqual(38);

            const second = await probe(deadFirst("::1"), (p) =>
                p.cert({ host: "two.test", port: server.port!, timeoutMs: 3000 }),
            );
            expect((second as any).success.daysLeft).toBe(days);
            expect(days).toBeLessThanOrEqual(40);
        },
    );

    it.skipIf(made.status !== 0)("names the site of a Host header in TLS too", async () => {
        const named: unknown[] = [];
        const server = createTlsServer(
            {
                key: readFileSync(join(dir, "k.pem"), "utf8"),
                cert: readFileSync(join(dir, "c.pem"), "utf8"),
            },
            (socket) => {
                named.push((socket as { servername?: unknown }).servername || null);
                socket.on("error", () => {});
                socket.on("data", () => socket.end("HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n"));
            },
        );
        await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
        const { port } = server.address() as AddressInfo;
        const net = fakeNet({ "origin.test": ["127.0.0.1"] }, () => true);
        for (const [host, headers] of [
            ["origin.test", {}],
            ["origin.test", { Host: "shop.test:8443" }],
            ["127.0.0.1", { host: "shop.test" }],
            ["127.0.0.1", {}],
            ["origin.test", { Host: "[::1]:8443" }],
        ] as const) {
            const url = `https://${host}:${port}/`;
            const result = await probe(net, (p) =>
                p.http({ url, timeoutMs: 3000, wantBody: false, ignoreTls: true, headers }),
            );
            expect(result._tag).toBe("Success");
        }
        server.close();
        expect(named).toEqual(["origin.test", "shop.test", "shop.test", null, null]);
    });

    it.skipIf(made.status !== 0)("times the TLS handshake apart from the connect", async () => {
        const server = Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            tls: {
                key: readFileSync(join(dir, "k.pem"), "utf8"),
                cert: readFileSync(join(dir, "c.pem"), "utf8"),
            },
            fetch: () => new Response("secure"),
        });
        servers.push(server);
        let heldMs = 0;
        const slow = createServer((client) => {
            client.once("data", (hello) => {
                const started = performance.now();
                client.pause();
                setTimeout(() => {
                    heldMs = performance.now() - started;
                    const upstream = connect(server.port!, "127.0.0.1", () => {
                        upstream.write(hello);
                        client.pipe(upstream).pipe(client);
                    });
                }, 120);
            });
            client.on("error", () => {});
        });
        await new Promise<void>((done) => slow.listen(0, "127.0.0.1", done));
        const result = await probe(open, (p) =>
            p.http({
                url: `https://127.0.0.1:${(slow.address() as AddressInfo).port}/`,
                timeoutMs: 3000,
                wantBody: false,
                ignoreTls: true,
            }),
        );
        slow.close();
        const trusting = await probe(open, (p) =>
            p.http({
                url: `https://127.0.0.1:${server.port}/`,
                timeoutMs: 3000,
                wantBody: false,
            }),
        );
        expect(trusting._tag).toBe("Failure");
        const { timing, latencyMs } = (result as any).success;
        expect(timing.tlsMs).toBeGreaterThanOrEqual(100);
        expectWithout({ ...timing, latencyMs }, heldMs);
    });
});

/** Speaks just enough SMTP. A command or the end of a message may be split over chunks, so it reads finished lines. */
const mailServer = async (listen: (onSocket: (socket: Socket) => void) => Server) => {
    const mails: string[] = [];
    const smtp = listen((socket) => {
        let unread = "";
        let message: string[] | undefined;
        socket.write("220 hi\r\n");
        socket.on("error", () => {});
        socket.on("data", (chunk) => {
            const lines = (unread + chunk).split("\r\n");
            unread = lines.pop()!;
            for (const line of lines) {
                if (message && line !== ".") {
                    message.push(line);
                    continue;
                }
                if (message) mails.push(message.join("\n"));
                message = !message && line === "DATA" ? [] : undefined;
                socket.write(message ? "354 go\r\n" : "250 ok\r\n");
            }
        });
    });
    await new Promise<void>((done) => smtp.listen(0, "127.0.0.1", done));
    return { smtp, port: (smtp.address() as AddressInfo).port, mails };
};

describe("a name with more than one address", () => {
    it.each(["::1", "192.0.2.1"])("tcp goes on to the next when %s is dead", async (dead) => {
        const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
        const tcp = await probe(deadFirst(dead), (p) =>
            p.tcp({ host: "two.test", port: listener.port, timeoutMs: 3000 }),
        );
        expect(tcp._tag).toBe("Success");
        listener.stop(true);
    });

    for (const dead of ["::1", "192.0.2.1"])
        itNeedsPing(`ping goes on to the next when ${dead} is dead`, async () => {
            const ping = await probe(deadFirst(dead), (p) =>
                p.ping({ host: "two.test", timeoutMs: 3000 }),
            );
            expect(ping._tag).toBe("Success");
        });

    const blackholes = Array.from({ length: 7 }, (_, i) => `192.0.2.${i + 1}`);
    const afterSeven = fakeNet({ "many.test": [...blackholes, "127.0.0.1"] }, () => true);
    const upgrades = () => {
        const server = Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            fetch: (request, self) =>
                self.upgrade(request) ? undefined : new Response("plain answer"),
            websocket: { message() {} },
        });
        servers.push(server);
        return server.port;
    };

    it("http and websocket reach the last of eight within the time of one check", async () => {
        const port = upgrades();
        const [plain, websocket] = await Promise.all([
            probe(afterSeven, (p) =>
                p.http({ url: `http://many.test:${port}/`, timeoutMs: 3000, wantBody: true }),
            ),
            probe(afterSeven, (p) =>
                p.websocket({ url: `ws://many.test:${port}/`, timeoutMs: 3000 }),
            ),
        ]);
        expect((plain as any).success).toMatchObject({ status: 200, body: "plain answer" });
        expect((plain as any).success.timing.connectMs).toBeLessThan(3000);
        expect(websocket._tag).toBe("Success");
    });

    it("http and websocket connect to none when one of the addresses is private", async () => {
        let connections = 0;
        const listener = Bun.listen({
            hostname: "127.0.0.1",
            port: 0,
            socket: { open: () => void connections++, data() {} },
        });
        const net = fakeNet({ "mixed.test": ["127.0.0.1", "10.0.0.5"] }, (a) => a !== "10.0.0.5");
        const at = `mixed.test:${listener.port}/`;
        for (const result of [
            await probe(net, (p) =>
                p.http({ url: `http://${at}`, timeoutMs: 1000, wantBody: false }),
            ),
            await probe(net, (p) => p.websocket({ url: `ws://${at}`, timeoutMs: 1000 })),
        ])
            expect(String((result as any).failure.reason)).toMatch(/private or reserved/);
        expect(connections).toBe(0);
        listener.stop(true);
    });

    it("sends mail through the next one", async () => {
        const { smtp, port, mails } = await mailServer(createServer);
        const mailer = createMailer({
            db: null,
            secret: "s".repeat(40),
            net: deadFirst("::1"),
            selfHosted: false,
            env: { SMTP_URL: `smtp://two.test:${port}`, MAIL_FROM: "a@two.test" },
        });
        await Effect.runPromise(
            Effect.gen(function* () {
                yield* (yield* Mailer).send({ to: "b@two.test", subject: "s", text: "t" });
            }).pipe(Effect.provide(mailer.layer)),
        );
        expect(mails).toHaveLength(1);
        smtp.close();
    });

    const attempt = <A>(
        list: string[],
        run: (address: string, signal: AbortSignal) => Promise<A>,
        allowed: (address: string) => boolean = () => true,
        limitMs = 3000,
    ) =>
        firstAddress(
            fakeNet({ "many.test": list }, allowed),
            "many.test",
            limitMs,
            AbortSignal.timeout(limitMs),
            run,
        );

    const deadV6 = Array.from({ length: 8 }, (_, i) => `2606:4700::${i + 1}`);

    it("reaches the one IPv4 address behind eight dead IPv6 ones", async () => {
        const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
        const net = fakeNet({ "many.test": [...deadV6, "127.0.0.1"] }, () => true);
        const tcp = await probe(net, (p) =>
            p.tcp({ host: "many.test", port: listener.port, timeoutMs: 3000 }),
        );
        expect(tcp._tag).toBe("Success");
        listener.stop(true);
    });

    it("refuses the whole name for a private address past the ones it would try", async () => {
        const tried: string[] = [];
        const refused = attempt(
            [...deadV6, "2606:4700::9", "fd00::1"],
            async (address) => tried.push(address),
            hosted.allowed,
        );
        await expect(refused).rejects.toThrow(/private or reserved/);
        expect(tried).toEqual([]);
    });

    it("gets to the last address within a one second limit", async () => {
        const good = deadV6.at(-1)!;
        const answer = await attempt(
            deadV6,
            (address) => (address === good ? Promise.resolve(address) : new Promise(() => {})),
            () => true,
            1000,
        );
        expect(answer).toBe(good);
    });

    it("keeps a slow address going while it tries a dead one", async () => {
        const answer = await attempt(["192.0.2.1", "192.0.2.2"], async (address) => {
            if (address.endsWith("2")) throw new Error("refused");
            await Bun.sleep(600);
            return address;
        });
        expect(answer).toBe("192.0.2.1");
    });

    it("stops the others once one has answered", async () => {
        const stopped: string[] = [];
        const answer = await attempt(["192.0.2.1", "192.0.2.2"], (address, signal) => {
            if (address.endsWith("2")) return Promise.resolve(address);
            signal.addEventListener("abort", () => stopped.push(address));
            return new Promise<string>(() => {});
        });
        expect(answer).toBe("192.0.2.2");
        expect(stopped).toEqual(["192.0.2.1"]);
    });

    it("gives the first address's reason when none answers", async () => {
        const failing = attempt(["192.0.2.1", "192.0.2.2"], async (address) => {
            throw new Error(`no ${address}`);
        });
        await expect(failing).rejects.toThrow("no 192.0.2.1");
    });

    it("tries none when one of them is refused", async () => {
        const tried: string[] = [];
        const refused = attempt(
            ["93.184.216.34", "10.0.0.5"],
            async (address) => tried.push(address),
            hosted.allowed,
        );
        await expect(refused).rejects.toThrow(/private or reserved/);
        expect(tried).toEqual([]);
    });
});

describe("mail over smtps", () => {
    const dir = mkdtempSync(join(tmpdir(), "uptime-smtps-"));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const [keyFile, certFile] = [join(dir, "k.pem"), join(dir, "c.pem")];
    const made = spawnSync(
        "openssl",
        `req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 40 -subj /CN=mail.test -addext subjectAltName=DNS:mail.test -keyout ${keyFile} -out ${certFile}`.split(
            " ",
        ),
    );

    it.skipIf(made.status !== 0)("arrives every time, however the server gets it", async () => {
        const cert = readFileSync(certFile, "utf8");
        const { smtp, port, mails } = await mailServer((onSocket) =>
            createTlsServer({ key: readFileSync(keyFile, "utf8"), cert }, onSocket),
        );
        const mailer = createMailer({
            db: null,
            secret: "s".repeat(40),
            net: fakeNet({ "mail.test": ["127.0.0.1"] }, () => true),
            selfHosted: false,
            env: { SMTP_URL: `smtps://mail.test:${port}`, MAIL_FROM: "a@mail.test" },
            createTransport: (options) => {
                const trusting = { ...options, tls: { ...options.tls, ca: cert } };
                return new Mail(new SMTPTransport(trusting), trusting);
            },
        });
        const send = (text: string) =>
            Effect.gen(function* () {
                yield* (yield* Mailer).send({ to: "b@mail.test", subject: "s", text });
            });
        await Effect.runPromise(
            Effect.forEach(
                Array.from({ length: 30 }, (_, i) => `mail ${i}`),
                send,
            ).pipe(Effect.provide(mailer.layer)),
        );
        expect(mails.map((mail) => mail.split("\n\n")[1]?.trim())).toEqual(
            Array.from({ length: 30 }, (_, i) => `mail ${i}`),
        );
        smtp.close();
    });
});

describe("notifier", () => {
    const mails: unknown[] = [];
    const MailerFake = Layer.succeed(Mailer, {
        send: (mail) => Effect.sync(() => void mails.push(mail)),
    });
    const notice: Notice = {
        event: "monitor.down",
        title: "[DOWN] api",
        text: "api is down: boom",
        monitor: { id: "m1", name: "api" },
        at: 1,
    };
    const send = (net: ReturnType<typeof defaultNet>, kind: any, target: string) =>
        Effect.runPromise(
            Effect.gen(function* () {
                const config: Record<string, string> =
                    kind === "email" ? { email: target } : { url: target };
                return yield* (yield* Notifier).send({ kind, config }, notice);
            }).pipe(
                Effect.provide(notifierLayer(net).pipe(Layer.provide(MailerFake))),
                Effect.result,
            ),
        );

    it("posts JSON to a webhook, text to Slack, content to Discord, and mails through the Mailer", async () => {
        const bodies: unknown[] = [];
        const server = serve(async (request) => {
            bodies.push({ type: request.headers.get("content-type"), body: await request.json() });
            return new Response("ok");
        });
        const url = `http://127.0.0.1:${server.port}/hook`;
        for (const kind of ["webhook", "slack", "discord"])
            expect((await send(open, kind, url))._tag).toBe("Success");
        expect(bodies).toEqual([
            { type: "application/json", body: notice },
            { type: "application/json", body: { text: "[DOWN] api\napi is down: boom" } },
            {
                type: "application/json",
                body: { content: "[DOWN] api\napi is down: boom", allowed_mentions: { parse: [] } },
            },
        ]);
        expect((await send(open, "email", "ops@example.com"))._tag).toBe("Success");
        expect(mails).toEqual([
            { to: "ops@example.com", subject: "[DOWN] api", text: "api is down: boom" },
        ]);
    });

    it("fails on a non-2xx answer without putting the URL in the reason", async () => {
        const server = serve(() => new Response("no", { status: 500 }));
        const url = `http://127.0.0.1:${server.port}/services/T0/B0/SECRET`;
        const result = await send(open, "slack", url);
        expect(result._tag).toBe("Failure");
        const reason = ((result as any).failure as NotifyFailed).reason;
        expect(reason).toBe("answered HTTP 500");
        expect(reason).not.toContain("SECRET");
    });

    it("does not post to a private address on a hosted install", async () => {
        let seen = 0;
        const server = serve(() => (seen++, new Response("ok")));
        const result = await send(hosted, "webhook", `http://127.0.0.1:${server.port}/`);
        expect(((result as any).failure as NotifyFailed).reason).toMatch(/private or reserved/);
        expect(seen).toBe(0);
    });
});
