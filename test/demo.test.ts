import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { eq, like } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import postgres from "postgres";
import { DEMO_EMAIL, refusal, seed } from "../scripts/demo";
import { monitors, user } from "../src/db-schema";
import { DATABASE_TIMEOUT_MS, describeDatabase, migrate, TEST_DATABASE_URL } from "./db";
import { open } from "./helpers";

describe("the demo script", () => {
    it("writes to someone else's database only when told to, and only to a disposable one", () => {
        expect(refusal("uptime_kit", 0, false)).toBeNull();
        expect(refusal("uptime_kit", 1, false)).toContain("did not make");
        expect(refusal("uptime_kit", 1, true)).toContain("demo, dev or test");
        expect(refusal("uptime_kit", 0, true)).toContain("demo, dev or test");
        expect(refusal("wk_dev", 1, false)).toContain("did not make");
        for (const name of ["latest", "devices_prod", "contest", "attestation", "demolition"])
            expect(refusal(name, 0, true)).toContain("demo, dev or test");
        for (const name of ["demo", "uptime_dev", "uptime_kit_test", "test-db", "wk_dev_2"])
            expect(refusal(name, 1, true)).toBeNull();
    });
});

describeDatabase("the demo data", () => {
    // Databases of its own: the suite's may have any name, and the name is what is tested.
    const made: Promise<string>[] = [];
    let over = false;
    const at = (name: string) =>
        Object.assign(new URL(TEST_DATABASE_URL!), { pathname: `/${name}` }).href;
    const query = async (database: string, text: string) => {
        const sql = postgres(at(database), { max: 1, onnotice: () => {} });
        try {
            return await sql.unsafe(text);
        } finally {
            await sql.end();
        }
    };
    // The name holds the second it was made, so that a later run can remove what a killed one left.
    const guardName = (kind: "demo" | "prod", second = Math.floor(Date.now() / 1000)) =>
        `wakebird_guard_${second}_${randomBytes(4).toString("hex")}_${kind}`;
    // Only names that guardName makes, and only over an hour old: another database may start the same way.
    const isLeftover = (name: string) => {
        const second = /^wakebird_guard_([0-9]{10})_[0-9a-f]{8}_(demo|prod)$/.exec(name)?.[1];
        return second !== undefined && Number(second) < Date.now() / 1000 - 3600;
    };
    const removeLeftovers = async () => {
        const rows = await query("postgres", "SELECT datname FROM pg_database");
        const old = rows.map((row) => row.datname as string).filter(isLeftover);
        // Without FORCE a database in use is refused, and another run may have dropped it already.
        await Promise.all(
            old.map((name) => query("postgres", `DROP DATABASE ${name}`).catch(() => {})),
        );
    };
    beforeAll(removeLeftovers, DATABASE_TIMEOUT_MS);
    // Noted as the creation starts, so that a test that times out in the middle of one still leaves nothing behind.
    const fresh = (kind: "demo" | "prod") => {
        // A test that timed out runs on, and must not make a database after the cleanup.
        if (over) return new Promise<never>(() => {});
        const name = guardName(kind);
        const created = query("postgres", `CREATE DATABASE ${name}`).then(() => name);
        made.push(created);
        return created;
    };
    it("removes a database that a killed run left over an hour ago, and no newer one", async () => {
        const left = guardName("demo", 1_000_000_000);
        await query("postgres", `CREATE DATABASE ${left}`);
        const recent = await fresh("demo");
        await removeLeftovers();
        const names = (await query("postgres", "SELECT datname FROM pg_database")).map(
            (row) => row.datname,
        );
        expect([names.includes(left), names.includes(recent)]).toEqual([false, true]);
        // Only asked about, not made: nothing would ever remove databases with these names.
        const others = [
            "wakebird_guard_1000000000_mine_keep",
            "wakebird_guard_1000000000_0a1b2c3d_demo_keep",
            "wakebird_guard_0a1b2c3d_demo",
        ];
        expect([left, recent, ...others].map(isLeftover)).toEqual([
            true,
            false,
            false,
            false,
            false,
        ]);
    });
    // All at once: each drop waits for a checkpoint of the server, and drops that wait together share one.
    afterAll(async () => {
        over = true;
        const drop = async (created: Promise<string>) =>
            query("postgres", `DROP DATABASE ${await created} WITH (FORCE)`);
        // Every drop is waited for, also when one of the creations failed.
        const failed = (await Promise.allSettled(made.map(drop))).find(
            (r) => r.status !== "fulfilled",
        );
        if (failed) throw (failed as PromiseRejectedResult).reason;
    }, DATABASE_TIMEOUT_MS);
    const tablesIn = async (database: string) =>
        (await query(database, "SELECT tablename FROM pg_tables WHERE schemaname = 'public'")).map(
            (row) => row.tablename,
        );
    const run = (url: string, reset = false) =>
        seed(url, { reset, baseURL: "http://localhost:5179", secret: "x".repeat(40) });

    it("signs in with the saved session, runs twice, and leaves others' data alone", async () => {
        const url = at(await fresh("demo"));
        await run(url);
        const { state } = await run(url);
        // The app's own migrator finds nothing left to do.
        await migrate(url, join(import.meta.dir, "../drizzle"));

        const app = await open({ databaseUrl: url });
        const own = () => app.db.select().from(monitors).where(like(monitors.id, "demo-%"));
        expect(await own()).toHaveLength(8);

        const cookie = state.cookies.map((c) => `${c.name}=${c.value}`).join("; ");
        const response = await app.send("/api/uptime/overview", "GET", undefined, { cookie });
        expect(response.status).toBe(200);
        expect((await response.json()).monitors).toHaveLength(8);
        const checkout = await app.send("/api/uptime/monitor-detail?id=demo-m3", "GET", undefined, {
            cookie,
        });
        const { locations, incidents, timing } = await checkout.json();
        expect(
            locations.map((l: { name: string; status: string; last: { ok: boolean } }) => [
                l.name,
                l.status,
                l.last.ok,
            ]),
        ).toEqual([
            ["This server", "online", true],
            ["Frankfurt", "online", false],
            ["Mumbai", "online", false],
        ]);
        expect(incidents[0].reason).toStartWith(
            "Down from Frankfurt and Mumbai, up from This server",
        );
        expect(timing.waitMs).toBeGreaterThan(0);
        // The sample addresses do not exist, so a sweep must not turn them all red.
        await app.checkDue(Date.now() + 86_400_000);
        expect((await own()).filter((m: { state: string }) => m.state === "up")).toHaveLength(7);

        const someone = await app.signUp("real@example.com");
        await app.addMonitor(someone);
        const before = await app.db.select().from(monitors);
        await expect(run(url)).rejects.toThrow("did not make");
        expect(await app.db.select().from(monitors)).toHaveLength(before.length);

        await run(url, true);
        expect(await app.db.select().from(monitors)).toHaveLength(8);
        expect((await app.db.select().from(user).where(eq(user.email, DEMO_EMAIL))).length).toBe(1);
        expect(await app.db.select().from(user)).toHaveLength(1);
    });

    it("goes by the database it is connected to, not the one in the address's path", async () => {
        const [demo, prod] = [await fresh("demo"), await fresh("prod")];
        await run(at(prod));
        await query(prod, `UPDATE "user" SET email = 'real@example.com'`);

        await expect(run(`${at(demo)}?database=${prod}`, true)).rejects.toThrow(`"${prod}"`);
        const users = await query(prod, `SELECT email FROM "user"`);
        expect(users.map((row) => row.email)).toEqual(["real@example.com"]);
        expect(await tablesIn(demo)).toEqual([]);
    });

    it("puts nothing into another app's database, with or without --reset", async () => {
        const other = await fresh("demo");
        await query(other, "CREATE TABLE invoices (id int)");
        for (const reset of [false, true])
            await expect(run(at(other), reset)).rejects.toThrow("not a Wakebird database");
        expect(await tablesIn(other)).toEqual(["invoices"]);
    });
});
