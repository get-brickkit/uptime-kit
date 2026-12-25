/**
 * Records which code the server runs as it starts, someone signs in and opens the dashboard, into scripts/start.order.
 * The release build lays the executable out by it. Run it after a change that moves a lot of code; it needs Docker.
 */
import { join } from "node:path";
import { $ } from "bun";

const root = join(import.meta.dir, "..");
const origin = "http://localhost:18081";
const login = { email: "start@example.com", password: "correct horse battery" };
const cleanUp = async () => {
    await $`docker rm -f -v record-app record-db`.quiet().nothrow();
    await $`docker network rm record`.quiet().nothrow();
};
const until = async (what: string, ready: () => Promise<boolean>) => {
    for (let i = 0; i < 240; i++) {
        if (await ready().catch(() => false)) return;
        await Bun.sleep(250);
    }
    throw new Error(`${what} did not start`);
};

await cleanUp();
try {
    await $`docker build -q --build-arg RECORD_START=1 -t wakebird:record ${root}`.quiet();
    await $`docker network create record`.quiet();
    await $`docker run -d --name record-db --network record -e POSTGRES_PASSWORD=record postgres:17`.quiet();
    await until(
        "Postgres",
        async () =>
            (await $`docker exec record-db pg_isready -h 127.0.0.1`.quiet().nothrow()).exitCode ===
            0,
    );
    const env = Object.entries({
        DATABASE_URL: "postgresql://postgres:record@record-db:5432/postgres",
        BASE_URL: origin,
        AUTH_SECRET: crypto.randomUUID(),
        ADMIN_EMAIL: login.email,
        ADMIN_PASSWORD: login.password,
        BUN_AOT_ORDER_OUT: "/tmp/start.order",
    }).flatMap(([name, value]) => ["-e", `${name}=${value}`]);
    await $`docker run -d --name record-app --network record -p 18081:8080 ${env} wakebird:record`.quiet();
    await until("The app", async () => (await fetch(`${origin}/_health`)).ok);
    const signedIn = await fetch(`${origin}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify(login),
    });
    if (!signedIn.ok) throw new Error(`Sign-in answered ${signedIn.status}`);
    const cookie = signedIn.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; ");
    for (const path of ["/", "/api/uptime/workspace", "/api/uptime/overview"]) {
        const { ok, status } = await fetch(origin + path, { headers: { cookie } });
        if (!ok) throw new Error(`${path} answered ${status}`);
    }
    await $`docker stop -t 60 record-app`.quiet();
    await $`docker cp record-app:/tmp/start.order ${join(root, "scripts/start.order")}`.quiet();
    console.log("Wrote scripts/start.order");
} finally {
    await cleanUp();
}
