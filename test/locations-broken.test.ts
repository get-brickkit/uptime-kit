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
        "sends nothing when a check breaks inside the worker, and logs why",
        async () => {
            const [{ url }] = (await s.sql`select url from monitors`) as unknown as [
                { url: string },
            ];
            await s.set({ locationIds: [s.places.fra.id] });
            // No site can do this: the address itself makes the check throw.
            await s.sql`update monitors set type = 'cert', url = 'not an address'`;
            s.nets.fra.state.sent = "";
            const before = await s.recorded();
            const frankfurt = s.children.findLast((c) => c.log().includes(s.nets.fra.url))!;
            await s.call("/api/uptime/check", { id: s.monitor });
            await until("the worker to say so", 60_000, async () =>
                frankfurt.log().includes("A check broke:"),
            );
            // Longer than the worker takes to send what it has.
            await Bun.sleep(5000);
            expect(s.nets.fra.state.sent).toBe("");
            expect(await s.recorded()).toBe(before);
            await s.sql`update monitors set type = 'http', url = ${url}`;
            await s.set({ locationIds: ["server", s.places.fra.id, s.places.bom.id] });
            await s.verdict(true);
        },
        LIMIT * 2,
    );
});
