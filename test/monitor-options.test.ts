import { afterAll, describe, expect, it, setSystemTime } from "bun:test";
import { Effect, Layer } from "effect";
import { judge } from "../src/check";
import {
    isDue,
    jsonPick,
    jsonQueryError,
    parseStatusCodes,
    pushOverdue,
    reminderDue,
    statusAccepted,
    utcDay,
} from "../src/logic";
import { Probe, probeLayer } from "../src/probe";
import { dailyStats, incidents, monitors } from "../src/schema";
import { defaultNet } from "../src/ssrf";
import { describeDatabase } from "./db";
import { crudOf, expectStatus, fakeProbe, open, unhurried, world } from "./helpers";
import { itNeedsPing } from "./ping";

type Target = Parameters<typeof judge>[0];
const base: Target = {
    type: "http",
    url: "https://site.test/",
    host: "",
    port: 0,
    timeoutMs: 5000,
    acceptedStatus: "200-399",
    method: "GET",
    headers: [],
    body: "",
    ignoreTls: false,
    followRedirects: true,
    invert: false,
    maxResponseMs: 0,
    jsonPath: "",
    jsonOp: "==",
    jsonExpected: "",
    dnsType: "A",
    dnsServer: "",
    keyword: "",
    keywordMode: "include",
    certWarnDays: 14,
    orgId: "team",
    components: [],
    degradedIsDown: false,
    intervalSec: 60,
};
const run = (target: Partial<Target>, w = world()) =>
    Effect.runPromise(judge({ ...base, ...target }).pipe(Effect.provide(fakeProbe(w))));

describe("status codes", () => {
    it("reads codes and ranges, and refuses anything else", () => {
        expect(parseStatusCodes("200-299, 301")).toEqual([
            [200, 299],
            [301, 301],
        ]);
        for (const bad of ["", "abc", "200-", "299-200", "99", "600", "200,,301"])
            expect(parseStatusCodes(bad)).toBeNull();
        expect(statusAccepted("200-299,301", 301)).toBe(true);
        expect(statusAccepted("200-299,301", 302)).toBe(false);
    });
});

const wasStopped = (error: string | null) => error?.includes("was stopped") === true;

describe("json path", () => {
    const doc = { a: { b: [{ c: 5 }, "x"] }, ok: true, name: "Ada" };
    it("picks dotted keys and indexes", () => {
        expect(jsonPick(doc, "a.b[0].c")).toEqual({ found: true, value: 5 });
        expect(jsonPick(doc, "$.a.b[1]")).toEqual({ found: true, value: "x" });
        expect(jsonPick(doc, "a.b[2]").found).toBe(false);
        expect(jsonPick(doc, "a.nope.c").found).toBe(false);
        expect(jsonPick(doc, "toString").found).toBe(false);
    });
    it.each([
        ["name", "==", "Ada", true],
        ["name", "==", "Bob", false],
        ["name", "!=", "Bob", true],
        ["name", "contains", "d", true],
        ["a.b[0].c", "<", "6", true],
        ["a.b[0].c", ">", "6", false],
        ["name", "regex", "^A.a$", true],
        ["ok", "==", "true", true],
    ])("%s %s %s is %p", async (path, op, expected, holds) => {
        const ask = () => jsonQueryError(JSON.stringify(doc), path, op, expected);
        expect((await unhurried(ask, wasStopped)) === null).toBe(holds);
    });
    it("names what is wrong", async () => {
        expect(await jsonQueryError("<html>", "a", "==", "1")).toBe("the response is not JSON");
        expect(await jsonQueryError("{}", "a", "==", "1")).toBe("a is not in the response");
        const broken = () => jsonQueryError('{"a":1}', "a", "regex", "(");
        expect(await unhurried(broken, wasStopped)).toContain("not a valid regular expression");
    });
    it("stops a regular expression that backtracks for too long, and keeps serving", async () => {
        const started = performance.now();
        const fault = await jsonQueryError(
            JSON.stringify({ a: `${"a".repeat(40)}!` }),
            "a",
            "regex",
            "^(a+)+$",
        );
        expect(fault).toContain("was stopped");
        expect(performance.now() - started).toBeLessThan(2000);
    });
});

describe("judging the http options", () => {
    it("accepts a list of codes and ranges", async () => {
        const w = world();
        w.status = 301;
        expect((await run({ acceptedStatus: "200-299,301" }, w)).ok).toBe(true);
        w.status = 302;
        expect(await run({ acceptedStatus: "200-299,301" }, w)).toMatchObject({
            ok: false,
            error: "status 302 is outside 200-299,301",
        });
    });
    it("hands the probe the request: method, headers, body, tls and redirect choices", async () => {
        const w = world();
        await run(
            {
                method: "POST",
                headers: [{ name: "X-Key", value: "s3" }],
                body: "{}",
                ignoreTls: true,
                followRedirects: false,
            },
            w,
        );
        expect(w.lastHttp).toMatchObject({
            method: "POST",
            headers: { "X-Key": "s3" },
            body: "{}",
            ignoreTls: true,
            followRedirects: false,
        });
    });
    it("goes upside down: down while it answers, up while it fails", async () => {
        const w = world();
        expect(await run({ invert: true }, w)).toMatchObject({
            ok: false,
            error: "up, but the monitor expects it to be down",
        });
        w.down.add(base.url);
        expect(await run({ invert: true }, w)).toMatchObject({ ok: true, error: null });
        w.status = 500;
        w.down.clear();
        expect((await run({ invert: true }, w)).ok).toBe(true);
    });
    it("is down when slower than the limit, and only then", async () => {
        const w = world();
        w.latencyMs = 500;
        expect((await run({ maxResponseMs: 500 }, w)).ok).toBe(true);
        expect(await run({ maxResponseMs: 499 }, w)).toMatchObject({
            ok: false,
            error: "responded in 500 ms, over the limit of 499 ms",
        });
        expect((await run({ maxResponseMs: 0 }, w)).ok).toBe(true);
    });
    it("checks a value in a JSON body", async () => {
        const w = world();
        w.body = '{"data":{"status":"ok","count":3}}';
        const q = (jsonOp: string, jsonExpected: string, jsonPath = "data.status") =>
            run({ jsonPath, jsonOp: jsonOp as any, jsonExpected }, w);
        expect((await q("==", "ok")).ok).toBe(true);
        expect((await q("!=", "ok")).ok).toBe(false);
        expect((await q("contains", "k")).ok).toBe(true);
        expect((await q("<", "4", "data.count")).ok).toBe(true);
        expect((await q(">", "4", "data.count")).ok).toBe(false);
        const regex = await unhurried(
            () => q("regex", "^o"),
            (outcome) => wasStopped(outcome.error),
        );
        expect(regex.ok).toBe(true);
        expect((await q("==", "x", "data.missing")).error).toBe(
            "data.missing is not in the response",
        );
    });
    it("applies the keyword rule together with the rest", async () => {
        const w = world();
        w.body = "hello";
        expect((await run({ keyword: "hello", maxResponseMs: 1 }, w)).ok).toBe(false);
        expect((await run({ keyword: "nope" }, w)).error).toBe('keyword "nope" not found');
    });
});

describe("judging ping, dns and websocket", () => {
    it("ping is up on a reply, down without one, and honours the response limit", async () => {
        const w = world();
        expect(await run({ type: "ping", host: "h.test" }, w)).toMatchObject({
            ok: true,
            latencyMs: 12,
        });
        expect((await run({ type: "ping", host: "h.test", maxResponseMs: 5 }, w)).ok).toBe(false);
        w.down.add("h.test");
        expect(await run({ type: "ping", host: "h.test" }, w)).toMatchObject({
            ok: false,
            error: "no reply to ping",
        });
    });
    it("dns is up when it resolves, and when the answer holds the expected text", async () => {
        const w = world();
        w.records = ["10 mail.example.com", "20 mx2.example.com"];
        const dns = { type: "dns", host: "example.com", dnsType: "MX" } as const;
        expect((await run(dns, w)).ok).toBe(true);
        expect((await run({ ...dns, keyword: "mail.example.com" }, w)).ok).toBe(true);
        expect(await run({ ...dns, keyword: "other" }, w)).toMatchObject({
            ok: false,
            error: 'keyword "other" not found',
        });
        w.down.add("example.com");
        expect((await run(dns, w)).error).toBe("ENOTFOUND");
    });
    it("websocket is up when the upgrade succeeds", async () => {
        const w = world();
        const ws = { type: "websocket", url: "wss://x.test/s" } as const;
        expect((await run(ws, w)).ok).toBe(true);
        w.down.add("wss://x.test/s");
        expect(await run(ws, w)).toMatchObject({ ok: false, error: "no upgrade" });
    });
    it("a push monitor that is judged has missed its heartbeat, and is never upside down", async () => {
        expect(await run({ type: "push", intervalSec: 60, invert: true })).toMatchObject({
            ok: false,
            error: "no heartbeat in 70 seconds",
        });
    });
});

describe("scheduling", () => {
    const m = {
        paused: false,
        intervalSec: 60,
        state: "up" as const,
        failures: 1,
        lastCheckedAt: 0,
    };
    it("retries at the retry interval while failing and not down", () => {
        expect(isDue({ ...m, retryIntervalSec: 30 }, 29_999)).toBe(false);
        expect(isDue({ ...m, retryIntervalSec: 30 }, 30_000)).toBe(true);
        expect(isDue({ ...m, retryIntervalSec: 0 }, 20_000)).toBe(true);
        expect(isDue({ ...m, retryIntervalSec: 30, state: "down" }, 30_000)).toBe(false);
    });
    it("a push monitor is overdue past its interval plus the grace, counting from creation when never pushed", () => {
        const p = { paused: false, intervalSec: 60, lastCheckedAt: null, createdAt: 1000 };
        expect(pushOverdue(p, 1000 + 69_999)).toBe(false);
        expect(pushOverdue(p, 1000 + 70_000)).toBe(true);
        expect(pushOverdue({ ...p, lastCheckedAt: 50_000 }, 50_000 + 69_999)).toBe(false);
        expect(pushOverdue({ ...p, paused: true }, 9e12)).toBe(false);
    });
    it("a reminder is due every N minutes after the last alert, and never when off", () => {
        const r = { resendMinutes: 5, lastAlertAt: 1000 };
        expect(reminderDue(r, 0, 1000 + 299_999)).toBe(false);
        expect(reminderDue(r, 0, 1000 + 300_000)).toBe(true);
        expect(reminderDue({ resendMinutes: 5, lastAlertAt: null }, 1000, 1000 + 300_000)).toBe(
            true,
        );
        expect(reminderDue({ resendMinutes: 0, lastAlertAt: null }, 0, 9e12)).toBe(false);
    });
});

const probeOf = <A>(
    net: ReturnType<typeof defaultNet>,
    use: (p: Probe["Service"]) => Effect.Effect<A, any>,
) =>
    Effect.runPromise(
        Effect.gen(function* () {
            return yield* use(yield* Probe);
        }).pipe(Effect.provide(probeLayer(net)), Effect.result),
    );
const hosted = defaultNet(false);
const open_ = defaultNet(true);
const servers: { stop(close?: boolean): unknown }[] = [];
afterAll(() => servers.forEach((s) => s.stop(true)));

describe("the real probes", () => {
    it("refuse private targets for ping, websocket and a private resolver", async () => {
        const ping = await probeOf(hosted, (p) => p.ping({ host: "127.0.0.1", timeoutMs: 2000 }));
        expect(ping._tag).toBe("Failure");
        expect(JSON.stringify(ping)).toContain("private or reserved");
        const ws = await probeOf(hosted, (p) =>
            p.websocket({ url: "ws://127.0.0.1:1/", timeoutMs: 2000 }),
        );
        expect(JSON.stringify(ws)).toContain("private or reserved");
        const dns = await probeOf(hosted, (p) =>
            p.dns({ host: "example.com", type: "A", server: "10.0.0.1", timeoutMs: 2000 }),
        );
        expect(JSON.stringify(dns)).toContain("resolver is private");
        const hostname = await probeOf(hosted, (p) =>
            p.dns({ host: "example.com", type: "A", server: "not-an-ip", timeoutMs: 2000 }),
        );
        expect(hostname._tag).toBe("Failure");
    });
    it("websocket is up on an upgrade and down on a plain answer", async () => {
        const server = Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            fetch: (request, s) =>
                new URL(request.url).pathname === "/ws" && s.upgrade(request)
                    ? undefined
                    : new Response("no", { status: 200 }),
            websocket: { message() {} },
        });
        servers.push(server);
        const up = await probeOf(open_, (p) =>
            p.websocket({ url: `ws://127.0.0.1:${server.port}/ws`, timeoutMs: 3000 }),
        );
        expect(up._tag).toBe("Success");
        const down = await probeOf(open_, (p) =>
            p.websocket({ url: `ws://127.0.0.1:${server.port}/plain`, timeoutMs: 3000 }),
        );
        expect(JSON.stringify(down)).toContain("no upgrade");
    });
    itNeedsPing("ping reads the latency of the system ping", async () => {
        const seen = await probeOf(open_, (p) => p.ping({ host: "127.0.0.1", timeoutMs: 3000 }));
        expect(seen._tag).toBe("Success");
    });
});

const suite = describeDatabase;

suite("monitor options through the service", () => {
    it("keeps header values secret on every read and keeps a saved value when its name is sent empty", async () => {
        const x = await open({ maxConnections: 1 });
        const a = await x.signUp();
        const m = await x.addMonitor(a, {
            method: "POST",
            headers: [{ name: "Authorization", value: "Bearer secret" }],
        });
        const crud = crudOf(a, "monitor");
        expect(JSON.stringify(await (await crud.get(m.id)).json())).not.toContain("secret");
        expect(JSON.stringify(await crud.list())).not.toContain("secret");
        expect(JSON.stringify(await a.call("/api/uptime/overview"))).not.toContain("secret");
        expect((await a.call("/api/uptime/overview")).monitors[0].headerNames).toEqual([
            "Authorization",
        ]);
        await crud.update(m.id, {
            headers: [
                { name: "authorization", value: "" },
                { name: "X-New", value: "n" },
            ],
        });
        const [row] = (await x.rows(monitors)) as any[];
        expect(row.headers).toEqual([
            { name: "authorization", value: "Bearer secret" },
            { name: "X-New", value: "n" },
        ]);
    });

    it("refuses bad status codes, private resolvers and private websocket targets", async () => {
        const x = await open({
            maxConnections: 1,
            net: { resolve: async () => ["127.0.0.1"], allowed: (a) => a !== "127.0.0.1" },
        });
        const a = await x.signUp();
        const crud = crudOf(a, "monitor");
        const refused = async (body: Record<string, unknown>) =>
            (await crud.create({ name: "x", ...body })).status;
        expect(await refused({ url: "https://site.test/", acceptedStatus: "nope" })).toBe(400);
        expect(await refused({ type: "dns", host: "example.com", dnsServer: "127.0.0.1" })).toBe(
            400,
        );
        expect(await refused({ type: "dns", host: "example.com", dnsServer: "ns.test" })).toBe(400);
        expect(await refused({ type: "dns", host: "example.com", dnsServer: "8.8.8.8" })).toBe(200);
        expect(await refused({ type: "websocket", url: "ws://site.test/" })).toBe(400);
        expect(await refused({ type: "websocket", url: "https://site.test/" })).toBe(400);
        expect(await refused({ type: "ping", host: "site.test" })).toBe(400);
        expect(
            await refused({
                type: "http",
                url: "https://site.test/",
                jsonOp: "regex",
                jsonExpected: "(",
            }),
        ).toBe(400);
    });

    it("stores description, tags and group, and lists by group", async () => {
        const x = await open({ maxConnections: 1 });
        const a = await x.signUp();
        await x.addMonitor(a, {
            description: "the site",
            tags: [{ name: "eu", color: "#1d9bf0" }],
            group: "Prod",
        });
        await x.addMonitor(a, { url: "https://other.test/", group: "Staging" });
        const [prod] = await crudOf(a, "monitor").list({ field: "group", op: "eq", value: "Prod" });
        expect(prod).toMatchObject({
            description: "the site",
            group: "Prod",
            tags: [{ name: "eu", color: "#1d9bf0" }],
        });
        expect((await a.call("/api/uptime/overview")).monitors.map((m: any) => m.group)).toEqual([
            "Prod",
            "Staging",
        ]);
        expect(
            (
                await crudOf(a, "monitor").create({
                    name: "t",
                    url: "https://t.test/",
                    tags: [{ name: "x", color: "red" }],
                })
            ).status,
        ).toBe(400);
    });
});

suite("failures that quote text Postgres does not take", () => {
    const long = "x".repeat(199);
    for (const [what, msg, reason] of [
        ["an emoji cut in half", `${long}\u{1f525}`, `${long}\ufffd`],
        ["a NUL byte", "disk\0 full", "disk full"],
        ["only a NUL byte", "\0", "reported down"],
        // Those words are Wakebird's own, for a page that gave no answer. A job that says them is down.
        ["Wakebird's words", "Cannot read the status page", '"Cannot read the status page"'],
    ] as const)
        it(`takes a push down with ${what} in its message`, async () => {
            const x = await open();
            const a = await x.signUp();
            const m = await x.addMonitor(a, { type: "push", url: "", retries: 0 });
            const [{ pushToken }] = await crudOf(a, "monitor").list();
            const query = new URLSearchParams({ status: "down", msg });
            await expectStatus(await x.send(`/api/push/${pushToken}?${query}`, "GET"), 200);
            await x.settle();
            expect((await crudOf(a, "monitor").list())[0].state).toBe("down");
            expect(await x.rows(incidents)).toMatchObject([{ monitorId: m.id, reason }]);
            expect(await x.rows(dailyStats)).toMatchObject([{ total: 1, up: 0 }]);
        });

    for (const [what, value, quoted] of [
        ["an emoji cut in half", `${"x".repeat(59)}\u{1f525}`, `${"x".repeat(59)}\ufffd`],
        ["a NUL byte", "a\0b", "ab"],
    ] as const)
        it(`takes a site down whose answer has ${what}`, async () => {
            const x = await open();
            const a = await x.signUp();
            await x.addMonitor(a, { retries: 0, jsonPath: "status", jsonExpected: "ok" });
            x.world.body = JSON.stringify({ status: value });
            await x.checkDue();
            await x.settle();
            expect((await crudOf(a, "monitor").list())[0].state).toBe("down");
            expect(await x.rows(incidents)).toMatchObject([
                { reason: `status is ${quoted}, expected == ok` },
            ]);
        });
});

suite("null in a new monitor", () => {
    it("is refused as the type, and is as good as left out in any other field", async () => {
        const x = await open();
        const a = await x.signUp();
        const create = (fields: Record<string, unknown>) =>
            a.raw("/api/uptime/monitor", { name: "m", url: "https://site.test/", ...fields });
        const refused = await create({ type: null });
        expect(refused.status).toBe(400);
        expect(await refused.text()).toContain("Choose what to check");
        await expectStatus(await create({ type: "tcp", host: null, port: 80 }), 400);
        await expectStatus(await create({ type: "dns", host: null }), 400);
        expect(await x.rows(monitors)).toEqual([]);
        await expectStatus(await create({ intervalSec: null, host: null }), 200);
        expect(await x.rows(monitors)).toMatchObject([{ type: "http", intervalSec: 60 }]);
    });
});

suite("an answer that is nested too deep to compare", () => {
    for (const invert of [false, true])
        it(`takes the monitor down${invert ? ", also when it should be down" : ""}`, async () => {
            const x = await open();
            const a = await x.signUp();
            await x.addMonitor(a, { retries: 0, jsonPath: "a", jsonExpected: "ok", invert });
            const deep = 50_000;
            x.world.body = `{"a":${"[".repeat(deep)}${"]".repeat(deep)}}`;
            await x.checkDue();
            await x.settle();
            expect((await crudOf(a, "monitor").list())[0].state).toBe("down");
            expect((await x.rows(incidents))[0].reason).toBe(
                "the answer cannot be checked: a is nested too deep",
            );
        });
});

suite("a check that breaks", () => {
    for (const invert of [false, true])
        it(`takes the monitor down${invert ? ", also when it should be down" : ""}`, async () => {
            const w = world();
            const probe = Layer.effect(
                Probe,
                Effect.map(Probe, (real) => ({ ...real, http: () => Effect.die("boom") })),
            ).pipe(Layer.provide(fakeProbe(w)));
            const x = await open({ probe });
            const a = await x.signUp();
            await x.addMonitor(a, { retries: 0, invert });
            await x.checkDue();
            await x.settle();
            expect((await crudOf(a, "monitor").list())[0].state).toBe("down");
            expect((await x.rows(incidents))[0].reason).toBe("the check broke: boom");
        });
});

suite("push monitors", () => {
    const push = (x: any, token: string, query = "", method = "GET") =>
        x.app.handle(new Request(`http://localhost/api/push/${token}${query}`, { method }));
    const start = async (extra: Record<string, unknown> = {}) => {
        const x = await open({ maxConnections: 1 });
        const a = await x.signUp();
        const slack = await a.call("/api/uptime/channel", {
            name: "s",
            kind: "slack",
            config: { url: "https://hooks.test/s/1" },
        });
        const m = await a.call("/api/uptime/monitor", {
            name: "job",
            type: "push",
            intervalSec: 60,
            retries: 0,
            channelIds: [slack.id],
            ...extra,
        });
        return { x, a, m };
    };

    it("gets a random token and no address to probe", async () => {
        const { m, a } = await start();
        expect(m.pushToken).toMatch(/^[A-Za-z0-9_-]{32}$/);
        const other = await a.call("/api/uptime/monitor", { name: "j2", type: "push" });
        expect(other.pushToken).not.toBe(m.pushToken);
        expect((await a.call("/api/uptime/overview")).monitors[0]).toMatchObject({
            pushToken: m.pushToken,
            target: "push",
        });
    });

    it("records a heartbeat as an up check, with the reported time, by GET or POST", async () => {
        const { x, a, m } = await start();
        const first = await push(x, m.pushToken, "?ping=42");
        expect(first.status).toBe(200);
        expect(await first.json()).toEqual({ ok: true });
        const overview = (await a.call("/api/uptime/overview")).monitors[0];
        expect(overview).toMatchObject({ state: "up", last: { ok: true, latencyMs: 42 } });
        await new Promise((r) => setTimeout(r, 1010));
        expect((await push(x, m.pushToken, "", "POST")).status).toBe(200);
    });

    it("records a push whose time is far too large, and the next one that day", async () => {
        const { x, a, m } = await start();
        const job = await a.call("/api/uptime/monitor", { name: "j2", type: "push", retries: 0 });
        const down = await push(x, m.pushToken, "?status=down&msg=x&ping=3000000000");
        expect(down.status).toBe(200);
        const [failed] = (await crudOf(a, "monitor").list()).filter((r) => r.id === m.id);
        expect(failed.state).toBe("down");
        await x.db.insert(dailyStats).values({
            id: `${job.id}:${utcDay(Date.now())}`,
            monitorId: job.id,
            day: utcDay(Date.now()),
            total: 1,
            up: 1,
            latencySum: 2_147_483_000,
        });
        expect((await push(x, job.pushToken, "?ping=2147483647")).status).toBe(200);
        const [day] = (await x.rows(dailyStats)).filter((d: any) => d.monitorId === job.id);
        expect(day).toMatchObject({ total: 2, up: 2, latencySum: 2_147_483_647 });
    });

    it("answers an unknown or malformed token with 404, and a hammering one with 429", async () => {
        const { x, m } = await start();
        expect((await push(x, "x".repeat(32))).status).toBe(404);
        expect((await push(x, "short")).status).toBe(404);
        expect((await push(x, m.pushToken)).status).toBe(200);
        expect((await push(x, m.pushToken)).status).toBe(429);
        expect((await push(x, m.pushToken, "", "DELETE")).status).toBe(405);
    });

    it("records a reported failure through the same pipeline: down, incident, notification", async () => {
        const { x, a, m } = await start();
        expect((await push(x, m.pushToken, "?status=down&msg=disk%20full")).status).toBe(200);
        await x.settle();
        expect((await a.call("/api/uptime/overview")).monitors[0]).toMatchObject({
            state: "down",
            last: { ok: false, error: "disk full" },
        });
        expect(await x.rows(incidents)).toHaveLength(1);
        expect(x.notifier.sent.map((s) => s.notice.title)).toEqual(["[DOWN] job"]);
    });

    it("goes down when no heartbeat arrives within interval plus grace, and comes back with the next one", async () => {
        const { x, a, m } = await start();
        const created = ((await x.rows(monitors)) as any[])[0].createdAt as number;
        expect(await x.checkDue(created + 69_000)).toBe(0);
        expect(await x.checkDue(created + 71_000)).toBe(1);
        await x.settle();
        expect((await a.call("/api/uptime/overview")).monitors[0]).toMatchObject({
            state: "down",
            last: { error: "no heartbeat in 70 seconds" },
        });
        expect(await x.rows(incidents)).toHaveLength(1);
        expect(x.notifier.sent.map((s) => s.notice.title)).toEqual(["[DOWN] job"]);
        try {
            setSystemTime(new Date(created + 72_000));
            expect((await push(x, m.pushToken)).status).toBe(200);
            await x.settle();
        } finally {
            setSystemTime();
        }
        expect(x.notifier.sent.map((s) => s.notice.event)).toEqual(["monitor.down", "monitor.up"]);
    });

    it("ignores a paused monitor's pushes and refuses a manual check", async () => {
        const { x, a, m } = await start({ paused: true });
        expect(await (await push(x, m.pushToken)).json()).toEqual({ ok: true, paused: true });
        expect((await a.raw("/api/uptime/check", { id: m.id })).status).toBe(400);
        expect(await x.checkDue(9e12)).toBe(0);
    });
});

suite("resend reminders", () => {
    it("alerts again every N minutes while down, not before, and not after it recovers", async () => {
        const x = await open({ maxConnections: 1 });
        const a = await x.signUp();
        const slack = await a.call("/api/uptime/channel", {
            name: "s",
            kind: "slack",
            config: { url: "https://hooks.test/s/1" },
        });
        await x.addMonitor(a, { retries: 0, resendMinutes: 5, channelIds: [slack.id] });
        x.world.down.add("https://site.test/");
        const t0 = Date.now();
        await x.checkDue(t0);
        await x.checkDue(t0 + 60_000 * 4);
        await x.settle();
        expect(x.notifier.sent.map((s) => s.notice.title)).toEqual(["[DOWN] site"]);
        await x.checkDue(t0 + 60_000 * 5);
        await x.settle();
        expect(x.notifier.sent.map((s) => s.notice.text)).toEqual([
            "site is down: connection refused",
            "site is down: connection refused (still down)",
        ]);
        expect(x.notifier.sent.map((s) => s.notice.reminder)).toEqual([undefined, true]);
        await x.checkDue(t0 + 60_000 * 9);
        await x.settle();
        expect(x.notifier.sent).toHaveLength(2);
        await x.checkDue(t0 + 60_000 * 10);
        await x.settle();
        expect(x.notifier.sent).toHaveLength(3);
        x.world.down.clear();
        await x.checkDue(t0 + 60_000 * 12);
        await x.settle();
        expect(x.notifier.sent.at(-1)!.notice.event).toBe("monitor.up");
        await x.checkDue(t0 + 60_000 * 30);
        await x.settle();
        expect(x.notifier.sent).toHaveLength(4);
    });

    it("sends none when resendMinutes is 0", async () => {
        const x = await open({ maxConnections: 1 });
        const a = await x.signUp();
        const slack = await a.call("/api/uptime/channel", {
            name: "s",
            kind: "slack",
            config: { url: "https://hooks.test/s/1" },
        });
        await x.addMonitor(a, { retries: 0, channelIds: [slack.id] });
        x.world.down.add("https://site.test/");
        const t0 = Date.now();
        for (let i = 0; i < 5; i++) await x.checkDue(t0 + i * 3_600_000);
        await x.settle();
        expect(x.notifier.sent).toHaveLength(1);
    });
});
