import { describe, it } from "bun:test";
import { describeDatabase } from "../db";

// Run by test/harness.test.ts in a process of its own. It is not named *.test.ts, so that no other run picks it up.
const after = (ms: number) => () => new Promise((resolve) => setTimeout(resolve, ms));

describeDatabase("database", () => {
    it("may be slow", after(300));
});

describe("pure", () => {
    it("is slow", after(5_200));
});
