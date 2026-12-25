import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import postgres from "postgres";
import { prepareDatabase, TEST_DATABASE_URL } from "./db";

const ROOT = join(import.meta.dir, "..");
/** The server counts a location as offline after this long here, instead of a minute. */
const OFFLINE_SEC = 30;
export const LIMIT = 180_000;

export type Child = { process: Bun.Subprocess; log: () => string };
export const run = (children: Child[], command: string[], env: Record<string, string>): Child => {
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

export const PRIVATE = { UPTIME_ALLOW_PRIVATE_TARGETS: "1" };

export const until = async <T>(
    what: string,
    ms: number,
    ask: () => Promise<T | false | undefined>,
) => {
    const end = Date.now() + ms;
    for (;;) {
        const got = await ask();
        if (got) return got;
        if (Date.now() > end) throw new Error(`waited ${ms} ms for ${what}`);
        await Bun.sleep(250);
    }
};

/** Waits until the server answers, and says what it printed when it ended before that or never does. */
export const untilItAnswers = async ({ process: child, log }: Child, base: string, ms: number) => {
    const end = Date.now() + ms;
    for (;;) {
        const signal = AbortSignal.timeout(Math.max(1, end - Date.now()));
        const up = await fetch(`${base}/_health`, { signal }).then(
            (r) => r.ok,
            () => false,
        );
        if (up) return;
        const code = child.exitCode ?? child.signalCode;
        if (code !== null) {
            // What it printed last may still be on its way.
            await Bun.sleep(100);
            throw new Error(`the server ended (${code}) before it answered:\n${log()}`);
        }
        if (Date.now() > end) throw new Error(`the server did not answer in ${ms} ms:\n${log()}`);
        await Bun.sleep(250);
    }
};

/**
 * A port for a server that starts seconds later. Below the ones that a system hands out for port 0 (32768 and up on
 * Linux, 49152 on macOS), or another test may be given it in the meantime. Free on every address, as the server
 * listens on them all.
 */
const freePort = () => {
    for (;;) {
        const port = 20_000 + Math.floor(Math.random() * 10_000);
        try {
            Bun.serve({ port, fetch: () => new Response() }).stop(true);
            return port;
        } catch {
            // Taken: the next one.
        }
    }
};

/** The line between one worker and the server. It keeps its port while it is cut, so that no other run can take it. */
async function network(server: string) {
    const state = { delayMs: 0, sent: "", handed: () => {} };
    const live = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        idleTimeout: 60,
        // A cut in the middle of a request leaves half of it, and nobody waits for the answer.
        error: () => new Response(null, { status: 502 }),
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
    let down = false;
    const open = new Set<Socket>();
    const line = createServer((from) => {
        if (down) return void from.destroy();
        const to = connect(live.port!, "127.0.0.1");
        for (const [socket, other] of [
            [from, to],
            [to, from],
        ] as const) {
            open.add(socket);
            socket.on("error", () => {});
            socket.on("close", () => {
                open.delete(socket);
                other.destroy();
            });
        }
        from.pipe(to).pipe(from);
    });
    await new Promise<void>((done) => line.listen(0, "127.0.0.1", done));
    const cut = () => {
        down = true;
        for (const socket of open) socket.destroy();
    };
    return {
        state,
        url: `http://127.0.0.1:${(line.address() as AddressInfo).port}`,
        cut,
        mend: () => void (down = false),
        close: () => {
            cut();
            line.close();
            live.stop(true);
        },
    };
}

/** A server, two workers and one monitor that all three check. */
export async function startLocations({
    mumbai,
    rule,
}: {
    /** Settings of the Mumbai worker. Without `PRIVATE` it refuses the address of the test's site. */
    mumbai: Record<string, string>;
    rule: "any" | "most";
}) {
    const children: Child[] = [];
    const web = { status: 200, slowMs: 0, body: "hello" };
    const site = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: async () => {
            await Bun.sleep(web.slowMs);
            return new Response(web.body, { status: web.status });
        },
    });
    const port = freePort();
    const base = `http://127.0.0.1:${port}`;
    const nets = { fra: await network(base), bom: await network(base) };
    const sql = postgres(await prepareDatabase(), { max: 1 });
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
        run(children, [process.execPath, "src/app.ts"], {
            WAKEBIRD_ROLE: "worker",
            WAKEBIRD_SERVER: nets[name].url,
            WAKEBIRD_WORKER_TOKEN: places[name].token,
            ...env,
        });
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
    const stop = async () => {
        for (const { process: child } of children) child.kill("SIGKILL");
        for (const net of Object.values(nets)) net.close();
        site.stop(true);
        await sql.end();
    };

    try {
        server = run(
            children,
            [process.execPath, "node_modules/@brickkit/cli/dist/bin.js", "start", "src/app.ts"],
            {
                DATABASE_URL: TEST_DATABASE_URL!,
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
        await untilItAnswers(server, base, 90_000);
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
        // Two processes can listen on one port, one on every address and one on 127.0.0.1, and neither is told.
        const [mine] = await sql`select count(*)::int as sessions from session`;
        if (mine!.sessions === 0) throw new Error(`another run's server answers on port ${port}`);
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
        worker("bom", mumbai);
        await Promise.all([online("fra"), online("bom")]);
        monitor = (
            await call("/api/uptime/monitor", {
                name: "shop",
                url: `http://127.0.0.1:${site.port}/`,
                intervalSec: 86_400,
                timeoutMs: 1000,
                retries: 0,
                locationIds: ["server", places.fra.id, places.bom.id],
                locationRule: rule,
            })
        ).json.id;
    } catch (error) {
        await stop();
        throw error;
    }
    // oxfmt-ignore
    return {
        base, sql, web, nets, places, children, server, monitor,
        call, worker, verdict, set, statusOf, online, view, recorded, totals, stop,
    };
}
