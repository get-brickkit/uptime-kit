import { describe, expect, it, spyOn } from "bun:test";
import { isRefusedAddress } from "../src/ssrf";
import { hasDatabase, TEST_DATABASE_URL } from "./db";
import { jwks } from "../src/auth-schema";
import { crudOf, expectStatus, fakeNet, hideKeys, open } from "./helpers";

const suite = describe.skipIf(!hasDatabase);

suite("accounts", () => {
    it("signs up, reads the session, signs out, and signs in again", async () => {
        const x = await open();
        const a = await x.signUp("ada@example.com");
        const session = await (
            await x.send("/api/auth/get-session", "GET", undefined, { cookie: a.cookie })
        ).json();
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
