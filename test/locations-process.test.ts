import { afterAll, beforeAll, expect, it } from "bun:test";
import { join } from "node:path";
import postgres from "postgres";
import { SYNC_PATH } from "../src/protocol";
import { describeDatabase, prepareDatabase } from "./db";

const suite = describeDatabase;
const ROOT = join(import.meta.dir, "..");
/** The server counts a location as offline after this long here, instead of a minute. */
const OFFLINE_SEC = 30;
const LIMIT = 180_000;

type Child = { process: Bun.Subprocess; log: () => string };
const children: Child[] = [];

const run = (command: string[], env: Record<string, string>): Child => {
    let log = "";
    const child = Bun.spawn(command, {
        cwd: ROOT,
        env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env },
        stdout: "pipe",
        stderr: "pipe",
    });
    for (const stream of [child.stdout, child.stderr])
        void (async () => {
            const decoder = new TextDecoder();
            for await (const chunk of stream) log += decoder.decode(chunk);
        })();
    const made = { process: child, log: () => log };
    children.push(made);
    return made;
};

const until = async <T>(what: string, ms: number, ask: () => Promise<T | false | undefined>) => {
    const end = Date.now() + ms;
    for (;;) {
        const got = await ask();
        if (got) return got;
        if (Date.now() > end) throw new Error(`waited ${ms} ms for ${what}`);
        await Bun.sleep(250);
    }
};

const freePort = () => {
    const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    const port = probe.port!;
    probe.stop(true);
    return port;
};

function network(server: string) {
    const state = { delayMs: 0, sent: "", handed: () => {} };
    const listen = (port: number) =>
        Bun.serve({
            port,
            hostname: "127.0.0.1",
            idleTimeout: 60,
            fetch: async (request) => {
                const body = await request.text();
                const results = JSON.parse(body).results as unknown[];
                if (results.length > 0) {
                    state.sent = body;
                    await Bun.sleep(state.delayMs);
                }
                const answer = await fetch(server + new URL(request.url).pathname, {
                    method: request.method,
                    headers: request.headers,
                    body,
                });
                const text = await answer.text();
                if (text.includes('"lease"')) state.handed();
                return new Response(text, {
                    status: answer.status,
                    headers: { "content-type": "application/json" },
                });
            },
        });
    let live = listen(0);
    const port = live.port!;
    return {
        state,
        url: `http://127.0.0.1:${port}`,
        cut: () => live.stop(true),
        mend: () => void (live = listen(port)),
    };
}

suite("the server and two workers, as processes", () => {
    let status = 200;
    let slowMs = 0;
    let body = "hello";
    const site = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: async () => {
            await Bun.sleep(slowMs);
            return new Response(body, { status });
        },
    });
    const port = freePort();
    const base = `http://127.0.0.1:${port}`;
    const nets = { fra: network(base), bom: network(base) };
    let sql: ReturnType<typeof postgres>;
    let server: Child;
    let cookie = "";
    let monitor = "";
    const places: Record<"fra" | "bom", { id: string; token: string }> = {} as never;

    const call = async (path: string, body?: unknown, method = body ? "POST" : "GET") => {
        const response = await fetch(base + path, {
            method,
            headers: { "content-type": "application/json", origin: base, cookie },
            ...(body ? { body: JSON.stringify(body) } : {}),
        });
        return { status: response.status, json: (await response.json()) as any };
    };
    const worker = (name: "fra" | "bom", env: Record<string, string> = {}) =>
        run([process.execPath, "src/app.ts"], {
            WAKEBIRD_ROLE: "worker",
            WAKEBIRD_SERVER: nets[name].url,
            WAKEBIRD_WORKER_TOKEN: places[name].token,
            ...env,
        });
    const PRIVATE = { UPTIME_ALLOW_PRIVATE_TARGETS: "1" };
    /**
     * Asks for a check until one says what is expected. "Check now" gives up after 8 seconds, and a busy machine
     * can need longer: the recorded result counts, not the answer to the click.
     */
    const verdict = async (ok: boolean) => {
        const from = Date.now();
        let asked = 0;
        return until(`a check that is ${ok ? "up" : "down"}`, 150_000, async () => {
            if (Date.now() - asked > 5000) {
                await call("/api/uptime/check", { id: monitor });
                asked = Date.now();
            }
            const [row] = await sql`select c.ok, c.error, c.checked_at, m.state from checks c
                join monitors m on m.id = c.monitor_id and m.last_checked_at >= c.checked_at
                order by c.checked_at desc limit 1`;
            return row && Number(row.checked_at) >= from && row.ok === ok && row;
        });
    };
    const set = (data: Record<string, unknown>) =>
        call(`/api/uptime/monitor/${monitor}`, { data }, "PATCH");
    const statusOf = async (id: string) =>
        (await call("/api/uptime/locations")).json.items.find((l: any) => l.id === id).status;
    const online = (name: "fra" | "bom") =>
        until(`${name} to be online`, 60_000, async () =>
            (await statusOf(places[name].id)) === "online" ? true : false,
        );
    const view = async () => (await call("/api/uptime/overview")).json.monitors[0];
    /** Rounds that were recorded and decided on. */
    const recorded = async () => {
        const [row] = await sql`select count(*) as n from checks c join monitors m
            on m.id = c.monitor_id and m.last_checked_at >= c.checked_at`;
        return Number(row!.n);
    };
    const totals = async () =>
        JSON.stringify(
            await sql`select (select count(*) from checks) as checks,
                (select count(*) from location_checks where reported_at is not null) as reported,
                (select sum(total) from daily_stats) as total,
                (select sum(up) from daily_stats) as up,
                (select state from monitors) as state`,
        );

    beforeAll(async () => {
        const url = await prepareDatabase();
        sql = postgres(url, { max: 1 });
        server = run(
            [process.execPath, "node_modules/@brickkit/cli/dist/bin.js", "start", "src/app.ts"],
            {
                DATABASE_URL: url,
                PORT: String(port),
                BASE_URL: base,
                AUTH_SECRET: "x".repeat(40),
                UPTIME_EDITION: "self-hosted",
                ADMIN_EMAIL: "owner@example.com",
                ADMIN_PASSWORD: "correct horse battery",
                WAKEBIRD_OFFLINE_AFTER_SEC: String(OFFLINE_SEC),
                ...PRIVATE,
            },
        );
        await until("the server", 90_000, () =>
            fetch(`${base}/_health`).then(
                (r) => r.ok,
                () => false,
            ),
        );
        const signedIn = await until("the first user", 30_000, async () => {
            const response = await fetch(`${base}/api/auth/sign-in/email`, {
                method: "POST",
                headers: { "content-type": "application/json", origin: base },
                body: JSON.stringify({
                    email: "owner@example.com",
                    password: "correct horse battery",
                }),
            });
            return response.ok && response;
        });
        cookie = signedIn.headers
            .getSetCookie()
            .map((c) => c.split(";")[0])
            .join("; ");
        for (const [key, name] of [
            ["fra", "Frankfurt"],
            ["bom", "Mumbai"],
        ] as const)
            places[key] = (await call("/api/uptime/add-location", { name })).json;
        worker("fra", PRIVATE);
        worker("bom");
        await Promise.all([online("fra"), online("bom")]);
        monitor = (
            await call("/api/uptime/monitor", {
                name: "shop",
                url: `http://127.0.0.1:${site.port}/`,
                intervalSec: 86_400,
                timeoutMs: 1000,
                retries: 0,
                locationIds: ["server", places.fra.id, places.bom.id],
                locationRule: "any",
            })
        ).json.id;
    }, LIMIT);

    afterAll(async () => {
        for (const { process: child } of children) child.kill("SIGKILL");
        for (const net of Object.values(nets)) net.cut();
        site.stop(true);
        await sql?.end();
    });

    it(
        "checks from all three, each under its own guard for private addresses",
        async () => {
            const first = await verdict(false);
            expect(first.error).toBe(
                "Down from Mumbai, up from This server and Frankfurt: that address is private or reserved, so it cannot be monitored",
            );
            await set({ locationRule: "most" });
            await verdict(true);
            children.find((c) => c.log().includes(nets.bom.url))!.process.kill("SIGKILL");
            worker("bom", PRIVATE);
        },
        LIMIT,
    );

    it(
        "is down when the site is, from everywhere",
        async () => {
            status = 500;
            // The new Mumbai worker may need a moment, and until then another reason is recorded.
            const row = await until("the same reason everywhere", 150_000, async () => {
                const seen = await verdict(false);
                return !seen.error.includes("private") && !seen.error.includes("no answer") && seen;
            });
            expect(row).toMatchObject({
                state: "down",
                error: "Down from This server, Frankfurt and Mumbai: status 500 is outside 200-399",
            });
            status = 200;
            expect((await verdict(true)).state).toBe("up");
        },
        LIMIT * 2,
    );

    it(
        "does not go down when only the server can be heard: its own line may be the one that is cut",
        async () => {
            const before = await recorded();
            nets.fra.cut();
            nets.bom.cut();
            status = 500;
            await until("an undecided round", 120_000, async () => {
                await call("/api/uptime/check", { id: monitor });
                return (await view()).undecided;
            });
            expect(await view()).toMatchObject({ state: "up", failures: 0, unchecked: false });
            expect(await recorded()).toBe(before);
            status = 200;
            nets.fra.mend();
            nets.bom.mend();
            await Promise.all([online("fra"), online("bom")]);
            expect((await verdict(true)).state).toBe("up");
        },
        LIMIT * 2,
    );

    it(
        "does not wait for a slow location when the others decide, and its late result changes nothing",
        async () => {
            nets.bom.state.delayMs = 14_000;
            nets.bom.state.sent = "";
            const row = await verdict(true);
            await until("the late result", 60_000, async () => nets.bom.state.sent !== "");
            const answered = async () =>
                (
                    await sql`select location_id from location_checks
                        where round_at = ${row.checked_at} and reported_at is not null`
                )
                    .map((r) => r.location_id)
                    .sort();
            const expected = ["server", places.fra.id].sort();
            expect(await answered()).toEqual(expected);
            await Bun.sleep(16_000);
            nets.bom.state.delayMs = 0;
            expect(await answered()).toEqual(expected);
            await online("bom");
        },
        LIMIT * 2,
    );

    it(
        "changes nothing when a result is sent again",
        async () => {
            nets.fra.state.sent = "";
            await verdict(true);
            await until("Frankfurt's result", 60_000, async () => nets.fra.state.sent !== "");
            await set({ paused: true });
            const replayed = nets.fra.state.sent;
            expect(JSON.parse(replayed).results).toHaveLength(1);
            const before = await totals();
            const send = (token: string, body: string) =>
                fetch(base + SYNC_PATH, {
                    method: "POST",
                    headers: {
                        "content-type": "application/json",
                        authorization: `Bearer ${token}`,
                    },
                    body,
                });
            expect((await send(places.fra.token, replayed)).status).toBe(200);
            const turned = replayed.replace('"ok":true', '"ok":false');
            expect(turned).not.toBe(replayed);
            expect((await send(places.fra.token, turned)).status).toBe(200);
            expect((await send(places.bom.token, turned)).status).toBe(200);
            expect(await totals()).toBe(before);
            await set({ paused: false });
        },
        LIMIT * 2,
    );

    it(
        "is down from a location whose site answers with JSON that is nested too deep",
        async () => {
            const everywhere = ["server", places.fra.id, places.bom.id];
            await set({ locationIds: [places.fra.id], jsonPath: "a", jsonExpected: "ok" });
            body = `{"a":${"[".repeat(50_000)}${"]".repeat(50_000)}}`;
            expect((await verdict(false)).error).toBe(
                "Down from Frankfurt: the answer cannot be checked: a is nested too deep",
            );
            body = "hello";
            await set({ locationIds: everywhere, jsonPath: "", jsonExpected: "" });
            await verdict(true);
        },
        LIMIT * 2,
    );

    it(
        "sends nothing when a check breaks inside the worker, and logs why",
        async () => {
            const [{ url }] = (await sql`select url from monitors`) as unknown as [{ url: string }];
            await set({ locationIds: [places.fra.id] });
            // No site can do this: the address itself makes the check throw.
            await sql`update monitors set type = 'cert', url = 'not an address'`;
            nets.fra.state.sent = "";
            const before = await recorded();
            const frankfurt = children.findLast((c) => c.log().includes(nets.fra.url))!;
            await call("/api/uptime/check", { id: monitor });
            await until("the worker to say so", 60_000, async () =>
                frankfurt.log().includes("A check broke:"),
            );
            // Longer than the worker takes to send what it has.
            await Bun.sleep(5000);
            expect(nets.fra.state.sent).toBe("");
            expect(await recorded()).toBe(before);
            await sql`update monitors set type = 'http', url = ${url}`;
            await set({ locationIds: ["server", places.fra.id, places.bom.id] });
            await verdict(true);
        },
        LIMIT * 2,
    );

    it(
        "goes on when a worker is killed in the middle of a check, and tells the owners once",
        async () => {
            const frankfurt = children.find((c) => c.log().includes(nets.fra.url))!;
            // The cut lines above may have cost it a notice already.
            const notices = () =>
                server.log().split("[mail] to owner@example.com: [OFFLINE] Frankfurt").length - 1;
            const earlier = notices();
            slowMs = 700;
            const leased = new Promise<void>((resolve) => (nets.fra.state.handed = resolve));
            const next = verdict(true);
            await leased;
            frankfurt.process.kill("SIGKILL");
            expect((await next).state).toBe("up");
            slowMs = 0;
            await until(
                "Frankfurt to be offline",
                120_000,
                async () => (await statusOf(places.fra.id)) === "offline",
            );
            await until("the notice", 60_000, async () => notices() > earlier);
            await verdict(true);
            expect(notices()).toBe(earlier + 1);
        },
        LIMIT * 2,
    );

    it(
        "notices a cut network, says when nothing checks a monitor, and recovers by itself",
        async () => {
            await set({ locationIds: [places.fra.id, places.bom.id] });
            await verdict(true);
            nets.bom.cut();
            await until(
                "Mumbai to be offline",
                90_000,
                async () => (await statusOf(places.bom.id)) === "offline",
            );
            expect(await view()).toMatchObject({ state: "up", unchecked: true });
            const refused = await call("/api/uptime/check", { id: monitor });
            expect(refused.json.message).toContain("every location");
            nets.bom.mend();
            await online("bom");
            await verdict(true);
            expect(await view()).toMatchObject({ state: "up", unchecked: false });
        },
        LIMIT * 2,
    );

    it(
        "refuses the token of a removed location at once, and says so in the worker's log",
        async () => {
            const mumbai = children.findLast((c) => c.log().includes(nets.bom.url))!;
            expect((await call("/api/uptime/remove-location", { id: places.bom.id })).status).toBe(
                200,
            );
            const refused = await fetch(base + SYNC_PATH, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${places.bom.token}`,
                },
                body: JSON.stringify({ protocol: 1, slots: 1, results: [] }),
            });
            expect(refused.status).toBe(401);
            await until("the worker to say so", 30_000, async () =>
                mumbai.log().includes("was the location removed?"),
            );
            expect(mumbai.log()).not.toContain(places.bom.token);
        },
        LIMIT,
    );
});
