import { describe, expect, it } from "bun:test";
import { eq, like } from "drizzle-orm";
import { DEMO_EMAIL, refusal, seed } from "../scripts/demo";
import { monitors, user } from "../src/db-schema";
import { hasDatabase, TEST_DATABASE_URL } from "./db";
import { open } from "./helpers";

describe("the demo script", () => {
    it("writes to someone else's database only when told to, and only to a disposable one", () => {
        expect(refusal("uptime_kit", 0, false)).toBeNull();
        expect(refusal("uptime_kit", 1, false)).toContain("did not make");
        expect(refusal("uptime_kit", 1, true)).toContain("demo, dev or test");
        expect(refusal("uptime_kit", 0, true)).toContain("demo, dev or test");
        expect(refusal("wk_dev", 1, false)).toContain("did not make");
        for (const name of ["demo", "uptime_dev", "uptime_kit_test"])
            expect(refusal(name, 1, true)).toBeNull();
    });
});

describe.skipIf(!hasDatabase)("the demo data", () => {
    it("signs in with the saved session, runs twice, and leaves others' data alone", async () => {
        const app = await open();
        const run = (reset = false) =>
            seed(TEST_DATABASE_URL!, {
                reset,
                baseURL: "http://localhost:5179",
                secret: "x".repeat(40),
            });
        const own = () => app.db.select().from(monitors).where(like(monitors.id, "demo-%"));

        await run();
        const { state } = await run();
        expect(await own()).toHaveLength(8);

        const cookie = state.cookies.map((c) => `${c.name}=${c.value}`).join("; ");
        const response = await app.send("/api/uptime/overview", "GET", undefined, { cookie });
        expect(response.status).toBe(200);
        expect((await response.json()).monitors).toHaveLength(8);
        // The sample addresses do not exist, so a sweep must not turn them all red.
        await app.checkDue(Date.now() + 86_400_000);
        expect((await own()).filter((m: { state: string }) => m.state === "up")).toHaveLength(7);

        const someone = await app.signUp("real@example.com");
        await app.addMonitor(someone);
        const before = await app.db.select().from(monitors);
        await expect(run()).rejects.toThrow("did not make");
        expect(await app.db.select().from(monitors)).toHaveLength(before.length);

        await run(true);
        expect(await app.db.select().from(monitors)).toHaveLength(8);
        expect((await app.db.select().from(user).where(eq(user.email, DEMO_EMAIL))).length).toBe(1);
        expect(await app.db.select().from(user)).toHaveLength(1);
    });
});
