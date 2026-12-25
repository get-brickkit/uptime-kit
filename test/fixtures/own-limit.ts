import { describe, it, setDefaultTimeout } from "bun:test";
import { describeDatabase } from "../db";

// Run by test/harness.test.ts in a process of its own: a file with a limit of its own, around a database group.
const after = (ms: number) => () => new Promise((resolve) => setTimeout(resolve, ms));
setDefaultTimeout(300);

describeDatabase("database", () => {
    it("may be slow", after(600));
});

describe("pure", () => {
    it("keeps the file's limit", after(900));
});
