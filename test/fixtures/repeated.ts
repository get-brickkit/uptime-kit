import { expect, it } from "bun:test";
import { sql } from "drizzle-orm";
import { open } from "../helpers";

// Run many times by test/harness.test.ts: the connections of one pass are closed before the next.
it("leaves no connection open", async () => {
    const x = await open();
    const [row] = await x.db.execute(
        sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database()`,
    );
    expect(row.n).toBeLessThan(6);
}, 60_000);
