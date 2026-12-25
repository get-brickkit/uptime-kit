import { afterAll, beforeAll, expect, it } from "bun:test";
import { SYNC_PATH } from "../src/protocol";
import { describeDatabase } from "./db";
import { LIMIT, PRIVATE, startLocations, until } from "./locations-system";

describeDatabase("the server and two workers, as processes", () => {
    let s: Awaited<ReturnType<typeof startLocations>>;
    beforeAll(async () => {
        s = await startLocations({ mumbai: {}, rule: "any" });
    }, LIMIT);
    afterAll(() => s?.stop());

    it(
        "checks from all three, each under its own guard for private addresses",
        async () => {
            const first = await s.verdict(false);
            expect(first.error).toBe(
                "Down from Mumbai, up from This server and Frankfurt: that address is private or reserved, so it cannot be monitored",
            );
            await s.set({ locationRule: "most" });
            await s.verdict(true);
            s.children.find((c) => c.log().includes(s.nets.bom.url))!.process.kill("SIGKILL");
            s.worker("bom", PRIVATE);
        },
        LIMIT,
    );

    it(
        "is down when the site is, from everywhere",
        async () => {
            s.web.status = 500;
            // The new Mumbai worker may need a moment, and until then another reason is recorded.
            const row = await until("the same reason everywhere", 150_000, async () => {
                const seen = await s.verdict(false);
                return !seen.error.includes("private") && !seen.error.includes("no answer") && seen;
            });
            expect(row).toMatchObject({
                state: "down",
                error: "Down from This server, Frankfurt and Mumbai: status 500 is outside 200-399",
            });
            s.web.status = 200;
            expect((await s.verdict(true)).state).toBe("up");
        },
        LIMIT * 2,
    );

    it(
        "does not go down when only the server can be heard: its own line may be the one that is cut",
        async () => {
            const before = await s.recorded();
            s.nets.fra.cut();
            s.nets.bom.cut();
            s.web.status = 500;
            await until("an undecided round", 120_000, async () => {
                await s.call("/api/uptime/check", { id: s.monitor });
                return (await s.view()).undecided;
            });
            expect(await s.view()).toMatchObject({ state: "up", failures: 0, unchecked: false });
            expect(await s.recorded()).toBe(before);
            s.web.status = 200;
            s.nets.fra.mend();
            s.nets.bom.mend();
            await Promise.all([s.online("fra"), s.online("bom")]);
            expect((await s.verdict(true)).state).toBe("up");
        },
        LIMIT * 2,
    );

    it(
        "refuses the token of a removed location at once, and says so in the worker's log",
        async () => {
            const mumbai = s.children.findLast((c) => c.log().includes(s.nets.bom.url))!;
            expect(
                (await s.call("/api/uptime/remove-location", { id: s.places.bom.id })).status,
            ).toBe(200);
            const refused = await fetch(s.base + SYNC_PATH, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${s.places.bom.token}`,
                },
                body: JSON.stringify({ protocol: 1, slots: 1, results: [] }),
            });
            expect(refused.status).toBe(401);
            await until("the worker to say so", 30_000, async () =>
                mumbai.log().includes("was the location removed?"),
            );
            expect(mumbai.log()).not.toContain(s.places.bom.token);
        },
        LIMIT,
    );
});
