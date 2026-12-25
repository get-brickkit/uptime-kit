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
});
