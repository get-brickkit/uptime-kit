import { afterAll, beforeAll, expect, it } from "bun:test";
import { describeDatabase } from "./db";
import { LIMIT, PRIVATE, startLocations, until } from "./locations-system";

describeDatabase("the server and two workers, when one is killed", () => {
    let s: Awaited<ReturnType<typeof startLocations>>;
    beforeAll(async () => {
        s = await startLocations({ mumbai: PRIVATE, rule: "most" });
    }, LIMIT);
    afterAll(() => s?.stop());

    it(
        "goes on when a worker is killed in the middle of a check, and tells the owners once",
        async () => {
            const frankfurt = s.children.find((c) => c.log().includes(s.nets.fra.url))!;
            const notices = () =>
                s.server.log().split("[mail] to owner@example.com: [OFFLINE] Frankfurt").length - 1;
            s.web.slowMs = 700;
            const leased = new Promise<void>((resolve) => (s.nets.fra.state.handed = resolve));
            const next = s.verdict(true);
            await leased;
            frankfurt.process.kill("SIGKILL");
            expect((await next).state).toBe("up");
            s.web.slowMs = 0;
            await until(
                "Frankfurt to be offline",
                120_000,
                async () => (await s.statusOf(s.places.fra.id)) === "offline",
            );
            await until("the notice", 60_000, async () => notices() > 0);
            await s.verdict(true);
            // The server looks for silent locations every 5 seconds: time for one more look.
            await Bun.sleep(6_000);
            expect(notices()).toBe(1);
        },
        LIMIT * 2,
    );
});
