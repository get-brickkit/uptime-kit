import { describe, expect, it, spyOn } from "bun:test";
import { connect, createServer, type AddressInfo } from "node:net";
import postgres from "postgres";
import { jwks } from "../src/auth-schema";
import { isRefusedAddress } from "../src/ssrf";
import { describeDatabase, TEST_DATABASE_URL } from "./db";
import { crudOf, expectStatus, fakeNet, hideKeys, open } from "./helpers";

const suite = describeDatabase;

/** The way to the test Postgres, on which a statement can get stuck and arrive later, and answers can be slow. */
const roadToPostgres = async () => {
    const url = new URL(TEST_DATABASE_URL!);
    const { hostname, port } = url;
    const road = {
        /** Holds back each connection that sends this, from there on. */
        stuck: "",
        arrive: [] as (() => void)[],
        /** Called when a read of the signing keys passes. Its answer takes the milliseconds this returns. */
        onRead: () => 0,
        url: "",
        close: () => {},
    };
    const server = createServer((app) => {
        const database = connect(Number(port) || 5432, hostname);
        let kept: Buffer[] | undefined;
        let slow = 0;
        const reads = new Set<string>();
        app.on("data", (data: Buffer) => {
            if (!kept && road.stuck && data.includes(road.stuck)) {
                const mine: Buffer[] = (kept = []);
                road.arrive.push(() => {
                    kept = undefined;
                    database.write(Buffer.concat(mine));
                });
            }
            // The driver sends a query's text once, with a name, and later only the name.
            const text = data.toString("latin1");
            // A Parse message: its letter, four bytes of length, the name and the text.
            for (const [, name] of text.matchAll(/P[^]{4}([^\0]+)\0select [^\0]* from "jwks"/g))
                reads.add(name!);
            slow =
                text.includes('from "jwks"') ||
                [...reads].some((name) => text.includes(`\0${name}\0`))
                    ? road.onRead()
                    : 0;
            if (kept) kept.push(data);
            else database.write(data);
        });
        database.on("data", (data) => {
            if (slow) setTimeout(() => app.write(data), slow);
            else app.write(data);
        });
        app.on("close", () => database.destroy());
        database.on("close", () => app.destroy());
        for (const socket of [app, database]) socket.on("error", () => {});
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    url.host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    road.url = url.href;
    road.close = () => void server.close();
    return road;
};

suite("accounts", () => {
    it("signs up, reads the session, signs out, and signs in again", async () => {
        const x = await open();
        const a = await x.signUp("ada@example.com");
        const answer = await x.send("/api/auth/get-session", "GET", undefined, {
            cookie: a.cookie,
        });
        expect(answer.headers.get("set-auth-jwt")).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/);
        const session = await answer.json();
        expect(session.user).toMatchObject({ email: "ada@example.com" });
        expect(session.user.password).toBeUndefined();
        await expectStatus(await a.raw("/api/uptime/overview"), 200);

        await expectStatus(
            await x.send("/api/auth/sign-out", "POST", {}, { cookie: a.cookie }),
            200,
        );
        await expectStatus(await a.raw("/api/uptime/overview"), 401);

        const back = await x.send(
            "/api/auth/sign-in/email",
            "POST",
            { email: "ada@example.com", password: "correct horse battery" },
            { "x-forwarded-for": "10.200.0.1" },
        );
        expect(back.status).toBe(200);
        const cookie = back.headers
            .getSetCookie()
            .map((c) => c.split(";")[0])
            .join("; ");
        await expectStatus(await x.send("/api/uptime/overview", "GET", undefined, { cookie }), 200);
    });

    // Better Auth reads 100 keys when nobody says how many, and `src/auth.ts` the newest 1000.
    for (const hidden of [0, 100, 150, 1000])
        it(`lets people sign in again after the auth secret changed, and loses nothing when it is put back, with ${hidden} older secrets behind it`, async () => {
            const start = (authSecret: string) =>
                open({ authSecret, databaseUrl: TEST_DATABASE_URL!, maxConnections: 4 });
            const x = await open();
            const ann = await x.signUp("ann@example.com");
            const session = (at: typeof x, cookie: string) =>
                at.send("/api/auth/get-session", "GET", undefined, { cookie });
            await expectStatus(await session(x, ann.cookie), 200);
            const first = (await x.rows(jwks)) as { id: string }[];
            expect(first).toHaveLength(1);

            await hideKeys(x.db, hidden);
            const made = async () => (await x.rows(jwks)).length - hidden - 1;

            const warned: string[] = [];
            const spy = spyOn(console, "warn").mockImplementation(
                (...args) => void warned.push(args.join(" ")),
            );
            try {
                // Two processes start at once.
                const changed = await Promise.all([start("y".repeat(40)), start("y".repeat(40))]);
                const again = await Promise.all(
                    changed.map((at) => at.signIn("ann@example.com", "correct horse battery")),
                );
                for (const at of changed)
                    for (const { cookie } of again) {
                        await expectStatus(await session(at, cookie), 200);
                        await expectStatus(
                            await at.send("/api/uptime/overview", "GET", undefined, { cookie }),
                            200,
                        );
                    }
                // One for each process at most.
                expect(await made()).toBeLessThanOrEqual(2);
                const told = warned.filter((line) => line.includes("AUTH_SECRET is not the one"));
                expect(told.length).toBeGreaterThanOrEqual(1);
                expect(told.length).toBeLessThanOrEqual(2);

                const back = await start("x".repeat(40));
                await expectStatus(await session(back, ann.cookie), 200);
                await expectStatus(
                    await back.send("/api/uptime/overview", "GET", undefined, {
                        cookie: ann.cookie,
                    }),
                    200,
                );
                const { keys } = await (await back.send("/api/auth/jwks", "GET")).json();
                expect(keys).toHaveLength(1);
                if (hidden < 1000) expect(keys[0].kid).toBe(first[0]!.id);
                expect(await made()).toBeLessThanOrEqual(3);
            } finally {
                spy.mockRestore();
            }
        }, 30_000);

    describe("while a new signing key cannot be stored", () => {
        // Each person has an address of their own: one address may read its session 100 times a minute.
        let person = 0;
        const start = async (options: Parameters<typeof open>[0]) => {
            const x = await open();
            await x.signUp("ann@example.com");
            await x.send("/api/auth/get-session", "GET");
            const before = ((await x.rows(jwks)) as unknown[]).length;
            const changed = await open({ authSecret: "y".repeat(40), ...options });
            const { cookie } = await changed.signIn("ann@example.com", "correct horse battery");
            /** What a few people at once are told, or "nothing" when nobody hears back. */
            const ask = async (people = 5) => {
                const answers = Promise.all(
                    Array.from({ length: people }, () =>
                        changed.send("/api/auth/get-session", "GET", undefined, {
                            cookie,
                            "x-forwarded-for": `10.77.0.${++person}`,
                        }),
                    ),
                );
                const told = await Promise.race([answers, Bun.sleep(8_000)]);
                return told ? [...new Set(told.map((r) => r.status))] : "nothing";
            };
            const made = async () => ((await x.rows(jwks)) as unknown[]).length - before;
            return { changed, ask, made };
        };

        it("answers, tries again, and makes one key even when the old tries arrive late", async () => {
            const road = await roadToPostgres();
            try {
                const { ask, made } = await start({ databaseUrl: road.url, maxConnections: 4 });
                // At its start: Postgres ends a transaction that goes quiet later.
                road.stuck = "begin";
                expect(await ask()).toEqual([500]);
                expect(await ask()).toEqual([500]);
                expect(road.arrive).toHaveLength(2);
                road.stuck = "";
                expect(await ask()).toEqual([200]);
                expect(await made()).toBe(1);
                for (const arrive of road.arrive) arrive();
                await Bun.sleep(500);
                expect(await made()).toBe(1);
                expect(await ask()).toEqual([200]);
            } finally {
                road.close();
            }
        }, 60_000);

        it("works again after the link died before the key was committed", async () => {
            const road = await roadToPostgres();
            try {
                const { ask, made } = await start({ databaseUrl: road.url, maxConnections: 2 });
                road.stuck = "commit";
                expect(await ask()).toEqual([500]);
                road.stuck = "";
                expect(road.arrive).toHaveLength(1);
                // More than once: the pool must not hand out the connection that Postgres closed.
                for (let i = 0; i < 5; i++) expect(await ask()).toEqual([200]);
                expect(await made()).toBe(1);
            } finally {
                road.close();
            }
        }, 60_000);

        it("makes one key when an old try arrives while a new one looks for a key", async () => {
            const road = await roadToPostgres();
            try {
                const { ask, made } = await start({ databaseUrl: road.url, maxConnections: 4 });
                road.stuck = "begin";
                expect(await ask()).toEqual([500]);
                road.stuck = "";
                // Better Auth reads the keys twice, and the third read is the look before a key is stored.
                let reads = 0;
                road.onRead = () => {
                    if (++reads === 3) setTimeout(road.arrive[0]!, 250);
                    return 800;
                };
                expect(await ask(1)).toEqual([200]);
                expect(reads).toBe(3);
                expect(await made()).toBe(1);
            } finally {
                road.close();
            }
        }, 60_000);

        it("keeps its database connections while the table is locked", async () => {
            const other = postgres(TEST_DATABASE_URL!, { max: 1 });
            const { changed, ask, made } = await start({
                databaseUrl: TEST_DATABASE_URL!,
                maxConnections: 2,
            });
            try {
                await other.begin(async (sql) => {
                    await sql`LOCK TABLE jwks IN SHARE MODE`;
                    for (let i = 0; i < 3; i++) expect(await ask()).toEqual([500]);
                    const page = changed.send("/api/uptime/public-status?slug=nope", "GET");
                    const answer = await Promise.race([page, Bun.sleep(8_000)]);
                    expect(answer?.status).toBe(404);
                });
                expect(await ask()).toEqual([200]);
                expect(await made()).toBe(1);
            } finally {
                await other.end();
            }
        }, 60_000);
    });

    it("refuses a wrong password, a short password and a taken email", async () => {
        const x = await open();
        await x.signUp("ada@example.com");
        const ip = { "x-forwarded-for": "10.201.0.1" };
        const wrong = await x.send(
            "/api/auth/sign-in/email",
            "POST",
            { email: "ada@example.com", password: "nope nope nope" },
            ip,
        );
        expect(wrong.status).toBe(401);
        expect(
            (
                await x.send(
                    "/api/auth/sign-up/email",
                    "POST",
                    { email: "b@example.com", password: "short", name: "b" },
                    ip,
                )
            ).status,
        ).toBe(400);
        expect(
            (
                await x.send(
                    "/api/auth/sign-up/email",
                    "POST",
                    { email: "ada@example.com", password: "correct horse battery", name: "a" },
                    ip,
                )
            ).status,
        ).toBeGreaterThanOrEqual(400);
    });

    it("stores no plain password", async () => {
        const x = await open();
        await x.signUp("ada@example.com");
        const { account } = await import("../src/auth-schema");
        const rows = (await x.rows(account)) as any[];
        expect(rows[0].password).toBeTruthy();
        expect(rows[0].password).not.toContain("correct horse");
    });

    it("slows sign-in down after ten tries from one address", async () => {
        const x = await open();
        const ip = { "x-forwarded-for": "10.202.0.7" };
        const statuses: number[] = [];
        for (let i = 0; i < 12; i++)
            statuses.push(
                (
                    await x.send(
                        "/api/auth/sign-in/email",
                        "POST",
                        { email: "nobody@example.com", password: "whatever12345" },
                        ip,
                    )
                ).status,
            );
        expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
        expect(statuses.slice(10)).toEqual([429, 429]);
    });
});

suite("limits per account", () => {
    it("has no cap on monitors, channels or status pages", async () => {
        const x = await open();
        const a = await x.signUp();
        for (let i = 0; i < 26; i++) await x.addMonitor(a);
        const channel = { name: "c", kind: "slack", config: { url: "https://hooks.test/s" } };
        for (let i = 0; i < 11; i++) await a.call("/api/uptime/channel", channel);
        for (let i = 0; i < 4; i++)
            await a.call("/api/uptime/status-page", { slug: `p${i}`, title: "t", groups: [] });
        expect((await a.call("/api/uptime/overview")).monitors).toHaveLength(26);
    });

    it("holds checks to every 20 seconds at most, on create and on update", async () => {
        const x = await open();
        const a = await x.signUp();
        await expectStatus(
            await a.raw("/api/uptime/monitor", {
                name: "n",
                url: "https://site.test/",
                intervalSec: 19,
            }),
            400,
        );
        await expectStatus(
            await a.raw("/api/uptime/monitor", {
                name: "n",
                url: "https://site.test/",
                intervalSec: 20,
            }),
            200,
        );
        const m = await x.addMonitor(a, { intervalSec: 60 });
        await expectStatus(await crudOf(a, "monitor").update(m.id, { intervalSec: 5 }), 400);
        await expectStatus(await crudOf(a, "monitor").update(m.id, { intervalSec: 30 }), 200);
    });

    it("rate limits check-now and test-notification per account", async () => {
        const x = await open();
        const a = await x.signUp();
        const b = await x.signUp();
        const m = await x.addMonitor(a);
        const mine = await x.addMonitor(b);
        const statuses: number[] = [];
        for (let i = 0; i < 32; i++)
            statuses.push((await a.raw("/api/uptime/check", { id: m.id })).status);
        expect(statuses.filter((s) => s === 200)).toHaveLength(30);
        expect(statuses.slice(30)).toEqual([429, 429]);
        await expectStatus(await b.raw("/api/uptime/check", { id: mine.id }), 200);
        const c = await a.call<{ id: string }>("/api/uptime/channel", {
            name: "c",
            kind: "slack",
            config: { url: "https://hooks.test/s" },
        });
        const tests: number[] = [];
        for (let i = 0; i < 7; i++)
            tests.push((await a.raw("/api/uptime/test-channel", { id: c.id })).status);
        expect(tests).toEqual([200, 200, 200, 200, 200, 429, 429]);
    });
});

suite("targets that are not on the public internet are refused when they are saved", () => {
    const open_ = () =>
        open({
            net: fakeNet(
                {
                    "public.test": ["93.184.216.34"],
                    "internal.test": ["10.0.0.5"],
                    "meta.test": ["169.254.169.254"],
                },
                (address) => !isRefusedAddress(address),
            ),
        });

    it("for http and certificate monitors", async () => {
        const x = await open_();
        const a = await x.signUp();
        const bad = [
            "http://127.0.0.1/",
            "http://localhost:8080/",
            "http://[::1]/",
            "http://169.254.169.254/latest/meta-data/",
            "http://10.0.0.1/",
            "http://192.168.1.1/",
            "http://172.16.0.1/",
            "http://100.64.0.1/",
            "http://0.0.0.0/",
            "http://[fd00::1]/",
            "http://[::ffff:127.0.0.1]/",
            "http://internal.test/",
            "http://meta.test/",
            "ftp://public.test/",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "not a url",
        ];
        for (const url of bad) {
            const response = await a.raw("/api/uptime/monitor", { name: "n", url });
            expect({ url, status: response.status }).toEqual({ url, status: 400 });
        }
        await expectStatus(
            await a.raw("/api/uptime/monitor", {
                name: "n",
                type: "cert",
                url: "http://public.test/",
            }),
            400,
        );
        await expectStatus(
            await a.raw("/api/uptime/monitor", {
                name: "n",
                type: "cert",
                url: "https://internal.test/",
            }),
            400,
        );
        await expectStatus(
            await a.raw("/api/uptime/monitor", { name: "n", url: "https://public.test/health" }),
            200,
        );
        await expectStatus(
            await a.raw("/api/uptime/monitor", { name: "n", url: "https://not-live-yet.test/" }),
            200,
        );
        const m = await x.addMonitor(a, { url: "https://public.test/" });
        await expectStatus(
            await crudOf(a, "monitor").update(m.id, { url: "http://169.254.169.254/" }),
            400,
        );
        await expectStatus(
            await crudOf(a, "monitor").update(m.id, { url: "https://public.test/other" }),
            200,
        );
    });

    it("for tcp monitors", async () => {
        const x = await open_();
        const a = await x.signUp();
        for (const host of [
            "127.0.0.1",
            "localhost",
            "10.1.1.1",
            "169.254.169.254",
            "internal.test",
            "::1",
        ])
            await expectStatus(
                await a.raw("/api/uptime/monitor", { name: "n", type: "tcp", host, port: 5432 }),
                400,
            );
        await expectStatus(
            await a.raw("/api/uptime/monitor", {
                name: "n",
                type: "tcp",
                host: "public.test",
                port: 0,
            }),
            400,
        );
        await expectStatus(
            await a.raw("/api/uptime/monitor", {
                name: "n",
                type: "tcp",
                host: "public.test",
                port: 5432,
            }),
            200,
        );
    });

    it("for webhook channels, which the server calls too", async () => {
        const x = await open_();
        const a = await x.signUp();
        for (const target of [
            "http://127.0.0.1/hook",
            "http://internal.test/hook",
            "http://169.254.169.254/",
            "file:///etc/passwd",
            "nope",
        ])
            await expectStatus(
                await a.raw("/api/uptime/channel", {
                    name: "c",
                    kind: "webhook",
                    config: { url: target },
                }),
                400,
            );
        await expectStatus(
            await a.raw("/api/uptime/channel", {
                name: "c",
                kind: "webhook",
                config: { url: "https://public.test/hook" },
            }),
            200,
        );
        const c = await a.call<{ id: string }>("/api/uptime/channel", {
            name: "d",
            kind: "slack",
            config: { url: "https://public.test/s" },
        });
        await expectStatus(
            await crudOf(a, "channel").update(c.id, { config: { url: "http://10.0.0.1/s" } }),
            400,
        );
        await expectStatus(
            await a.raw("/api/uptime/channel", {
                name: "m",
                kind: "email",
                config: { email: "not an email" },
            }),
            400,
        );
    });

    it("unless the self-hosting switch is on", async () => {
        const x = await open({ net: fakeNet({}, () => true) });
        const a = await x.signUp();
        await expectStatus(
            await a.raw("/api/uptime/monitor", { name: "n", url: "http://127.0.0.1:3000/" }),
            200,
        );
    });
});

suite("scrubbing what a monitor's address shows", () => {
    it("hides credentials, the query string and the fragment on every read", async () => {
        const x = await open();
        const a = await x.signUp();
        const m = await x.addMonitor(a, {
            url: "https://user:pass@site.test:8443/health?token=SECRET&x=1#frag",
        });
        const shown = JSON.stringify([
            m,
            await crudOf(a, "monitor").list(),
            await (await crudOf(a, "monitor").get(m.id)).json(),
            await a.call("/api/uptime/overview"),
        ]);
        for (const secret of ["user", "pass", "SECRET", "token", "frag", "x=1"])
            expect(shown).not.toContain(secret);
        expect(shown).toContain("https://site.test:8443/health");
    });
});
