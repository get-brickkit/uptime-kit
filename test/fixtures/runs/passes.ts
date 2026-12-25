import { expect, it } from "bun:test";

// Run by test/run.test.ts, like the other files here.
it("asks for a refusal", () => {
    console.error("ERROR a refusal the test asked for");
    expect(1).toBe(1);
});
it.skip("cannot run here", () => {});
