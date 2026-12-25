import { it } from "bun:test";

// Run by test/harness.test.ts in a process of its own: a test that is still waiting when the database changes.
it("waits", () => new Promise((resolve) => setTimeout(resolve, 12_000)), 20_000);
