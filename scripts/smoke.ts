import { strict as assert } from "node:assert";
import { $ } from "bun";

const image = process.argv[2] ?? "wakebird:smoke";
const origin = "http://localhost:18080";
const login = { email: "smoke@example.com", password: "correct horse battery" };
const until = async (what: string, ready: () => Promise<boolean>) => {
    for (let i = 0; i < 120; i++) {
        if (await ready().catch(() => false)) return;
        await Bun.sleep(500);
    }
    throw new Error(`${what} did not start`);
};
const cleanUp = async () => {
    await $`docker rm -f smoke-app smoke-db`.quiet().nothrow();
    await $`docker network rm smoke`.quiet().nothrow();
};

const received: any[] = [];
const receiver = Bun.serve({
    port: 18081,
    async fetch(request) {
        received.push(await request.json());
        return new Response("ok");
    },
});

await cleanUp();
try {
    await $`docker network create smoke`.quiet();
    await $`docker run -d --name smoke-db --network smoke -e POSTGRES_PASSWORD=smoke postgres:17`.quiet();
    await until(
        "Postgres",
        async () =>
            (await $`docker exec smoke-db pg_isready -h 127.0.0.1`.quiet().nothrow()).exitCode ===
            0,
    );
    const env = Object.entries({
        DATABASE_URL: "postgresql://postgres:smoke@smoke-db:5432/postgres",
        BASE_URL: origin,
        AUTH_SECRET: crypto.randomUUID(),
        UPTIME_ALLOW_PRIVATE_TARGETS: "1",
    }).flatMap(([name, value]) => ["-e", `${name}=${value}`]);
    await $`docker run -d --name smoke-app --network smoke --add-host=host.docker.internal:host-gateway -p 18080:8080 ${env} ${image}`.quiet();
    await until("The app", async () => (await fetch(`${origin}/_health`)).ok);
    assert.equal((await fetch(origin)).status, 200);

    let cookie = "";
    const post = async (path: string, body: unknown) => {
        const response = await fetch(origin + path, {
            method: "POST",
            headers: { "content-type": "application/json", origin, cookie },
            body: JSON.stringify(body),
        });
        assert.equal(response.status, 200, `${path}: ${await response.clone().text()}`);
        return response;
    };
    // A fresh install has no account: the log holds the link that makes one.
    const link = (await $`docker logs smoke-app`.text()).match(/\/setup#([\w-]+)/);
    assert.ok(link, "The log has no setup link");
    await post("/api/uptime/setup", { token: link[1], ...login });
    const signedIn = await post("/api/auth/sign-in/email", login);
    cookie = signedIn.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; ");

    const call = async (path: string, body: unknown): Promise<any> =>
        (await post(`/api/uptime/${path}`, body)).json();
    const check = async (monitor: Record<string, unknown>) => {
        const { id } = await call("monitor", { name: "smoke", url: "", ...monitor });
        return { id, ...(await call("check", { id })) };
    };
    const health = { url: "http://127.0.0.1:8080/_health", jsonPath: "$.status", jsonOp: "regex" };
    const up = await check({ ...health, jsonExpected: "^ok$" });
    assert.equal(up.ok, true);
    assert.match((await check({ ...health, jsonExpected: "^no$" })).error, /expected regex/);
    assert.equal((await check({ type: "ping", host: "127.0.0.1" })).ok, true);

    const channel = await call("channel", {
        name: "smoke",
        kind: "webhook",
        config: { url: "http://host.docker.internal:18081/" },
    });
    assert.deepEqual(await call("test-channel", { id: channel.id }), { ok: true, error: null });
    assert.equal(received[0]?.event, "test");

    await call("status-page", {
        slug: "smoke",
        title: "Smoke status",
        groups: [{ name: "All", monitorIds: [up.id] }],
    });
    assert.equal((await fetch(`${origin}/status/smoke`)).status, 200);
    const page: any = await (await fetch(`${origin}/api/uptime/public-status?slug=smoke`)).json();
    assert.equal(page.title, "Smoke status");
    assert.equal(page.groups[0].monitors[0].state, "up");

    const { key } = await call("create-api-key", { name: "smoke", access: "read" });
    const mcp = await fetch(`${origin}/mcp`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "x-api-key": key,
        },
        body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "list_monitors", arguments: {} },
        }),
    });
    assert.equal(mcp.status, 200);
    const { result }: any = await mcp.json();
    assert.equal(JSON.parse(result.content[0].text).monitors.length, 3);
    console.log("The image works.");
} catch (error) {
    console.error(await $`docker logs smoke-app`.quiet().nothrow().text());
    throw error;
} finally {
    await receiver.stop(true);
    await cleanUp();
}
