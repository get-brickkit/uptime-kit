import { it } from "bun:test";
import { requireDatabase } from "../db";

// Run by test/harness.test.ts in a process of its own. It ends when the server's answer has been dealt with, however
// long the driver tries again before it hands that answer on.
it("asks whether the database is there", () => requireDatabase(), 30_000);
