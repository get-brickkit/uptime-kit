import { afterAll, beforeAll, expect, it } from "bun:test";
import { describeDatabase } from "./db";
import { LIMIT, PRIVATE, startLocations, until } from "./locations-system";

describeDatabase("the server and two workers, when a check breaks", () => {
    let s: Awaited<ReturnType<typeof startLocations>>;
    beforeAll(async () => {
        s = await startLocations({ mumbai: PRIVATE, rule: "most" });
    }, LIMIT);
    afterAll(() => s?.stop());

    it(
        "is down from a location whose site answers with JSON that is nested too deep",
        async () => {
            const everywhere = ["server", s.places.fra.id, s.places.bom.id];
            await s.set({ locationIds: [s.places.fra.id], jsonPath: "a", jsonExpected: "ok" });
            s.web.body = `{"a":${"[".repeat(50_000)}${"]".repeat(50_000)}}`;
            expect((await s.verdict(false)).error).toBe(
                "Down from Frankfurt: the answer cannot be checked: a is nested too deep",
            );
            s.web.body = "hello";
            await s.set({ locationIds: everywhere, jsonPath: "", jsonExpected: "" });
            await s.verdict(true);
        },
        LIMIT * 2,
    );

    it(
        "says that a check broke inside the worker, and leaves the reason in the worker's log",
        async () => {
            const [{ url }] = (await s.sql`select url from monitors`) as unknown as [
                { url: string },
            ];
            await s.set({ locationIds: [s.places.fra.id] });
            // No site can do this: the address itself makes the check throw.
            await s.sql`update monitors set type = 'cert', url = 'not an address'`;
            const before = await s.recorded();
            const frankfurt = s.children.findLast((c) => c.log().includes(s.nets.fra.url))!;
            await s.call("/api/uptime/check", { id: s.monitor });
            const seen = await until("the monitor to say so", 60_000, async () => {
                const [now] = (await s.call("/api/uptime/overview")).json.monitors;
                return now.broken.length > 0 && now;
            });
            expect(seen).toMatchObject({ state: "up", broken: [{ name: "Frankfurt" }] });
            expect(frankfurt.log()).toContain("A check broke:");
            expect(await s.recorded()).toBe(before);
            await s.sql`update monitors set type = 'http', url = ${url}`;
            await s.set({ locationIds: ["server", s.places.fra.id, s.places.bom.id] });
            await s.verdict(true);
            expect((await s.call("/api/uptime/overview")).json.monitors[0].broken).toEqual([]);
        },
        LIMIT * 2,
    );
});
