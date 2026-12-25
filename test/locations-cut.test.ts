import { afterAll, beforeAll, expect, it } from "bun:test";
import { describeDatabase } from "./db";
import { LIMIT, PRIVATE, startLocations, until } from "./locations-system";

describeDatabase("the server and two workers, when a line is cut", () => {
    let s: Awaited<ReturnType<typeof startLocations>>;
    beforeAll(async () => {
        s = await startLocations({ mumbai: PRIVATE, rule: "most" });
    }, LIMIT);
    afterAll(() => s?.stop());

    it(
        "notices a cut network, says when nothing checks a monitor, and recovers by itself",
        async () => {
            await s.set({ locationIds: [s.places.fra.id, s.places.bom.id] });
            await s.verdict(true);
            s.nets.fra.cut();
            s.nets.bom.cut();
            for (const { id } of [s.places.fra, s.places.bom])
                await until(
                    "both to be offline",
                    90_000,
                    async () => (await s.statusOf(id)) === "offline",
                );
            expect(await s.view()).toMatchObject({ state: "up", unchecked: true });
            const refused = await s.call("/api/uptime/check", { id: s.monitor });
            expect(refused.json.message).toContain("every location");
            s.nets.bom.mend();
            await s.online("bom");
            await s.verdict(true);
            expect(await s.view()).toMatchObject({ state: "up", unchecked: false });
        },
        LIMIT * 2,
    );
});
