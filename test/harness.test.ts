import { describe, expect, it, spyOn } from "bun:test";
import { hasDatabase } from "./db";
import { open } from "./helpers";

describe.skipIf(!hasDatabase)("the test harness", () => {
    it("starts the app before it serves requests, so Brick does not warn", async () => {
        const warn = spyOn(console, "warn");
        try {
            const x = await open();
            await x.send("/api/uptime/overview", "GET");
            expect(warn.mock.calls.join("\n")).not.toContain("nothing started the app");
        } finally {
            warn.mockRestore();
        }
    });

    it("counts a per-address limit, with and without a forwarded address", async () => {
        const x = await open();
        const unlock = async (headers: HeadersInit = {}) =>
            (
                await x.send(
                    "/api/uptime/unlock-page",
                    "POST",
                    { slug: "no-such-page", password: "wrong" },
                    headers,
                )
            ).status;
        const addresses: HeadersInit[] = [{ "x-forwarded-for": "203.0.113.50" }, {}];
        for (const headers of addresses) {
            const seen: number[] = [];
            for (let i = 0; i < 11; i++) seen.push(await unlock(headers));
            expect(seen).toEqual([...Array(10).fill(404), 429]);
        }
    });
});
