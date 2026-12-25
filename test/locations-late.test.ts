import { afterAll, beforeAll, expect, it } from "bun:test";
import { SYNC_PATH } from "../src/protocol";
import { describeDatabase } from "./db";
import { LIMIT, PRIVATE, startLocations, until } from "./locations-system";

describeDatabase("the server and two workers, when a result is late or comes twice", () => {
    let s: Awaited<ReturnType<typeof startLocations>>;
    beforeAll(async () => {
        s = await startLocations({ mumbai: PRIVATE, rule: "most" });
    }, LIMIT);
    afterAll(() => s?.stop());

    it(
        "does not wait for a slow location when the others decide, and its late result changes nothing",
        async () => {
            s.nets.bom.state.delayMs = 14_000;
            s.nets.bom.state.sent = "";
            const row = await s.verdict(true);
            await until("the late result", 60_000, async () => s.nets.bom.state.sent !== "");
            const answered = async () =>
                (
                    await s.sql`select location_id from location_checks
                        where round_at = ${row.checked_at} and reported_at is not null`
                )
                    .map((r) => r.location_id)
                    .sort();
            const expected = ["server", s.places.fra.id].sort();
            expect(await answered()).toEqual(expected);
            await Bun.sleep(16_000);
            s.nets.bom.state.delayMs = 0;
            expect(await answered()).toEqual(expected);
            await s.online("bom");
        },
        LIMIT * 2,
    );

    it(
        "changes nothing when a result is sent again",
        async () => {
            s.nets.fra.state.sent = "";
            await s.verdict(true);
            await until("Frankfurt's result", 60_000, async () => s.nets.fra.state.sent !== "");
            await s.set({ paused: true });
            const replayed = s.nets.fra.state.sent;
            expect(JSON.parse(replayed).results).toHaveLength(1);
            const before = await s.totals();
            const send = (token: string, body: string) =>
                fetch(s.base + SYNC_PATH, {
                    method: "POST",
                    headers: {
                        "content-type": "application/json",
                        authorization: `Bearer ${token}`,
                    },
                    body,
                });
            expect((await send(s.places.fra.token, replayed)).status).toBe(200);
            const turned = replayed.replace('"ok":true', '"ok":false');
            expect(turned).not.toBe(replayed);
            expect((await send(s.places.fra.token, turned)).status).toBe(200);
            expect((await send(s.places.bom.token, turned)).status).toBe(200);
            expect(await s.totals()).toBe(before);
            await s.set({ paused: false });
        },
        LIMIT * 2,
    );
});
