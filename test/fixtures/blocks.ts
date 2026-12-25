import { it } from "bun:test";
import { requireDatabase } from "../db";

// Run by test/harness.test.ts with a limit of one second to connect: nothing in this process moves for longer than that.
it("holds up its process while it connects", async () => {
    const asked = requireDatabase();
    await Bun.sleep(0);
    Bun.sleepSync(1_500);
    await asked;
}, 30_000);
