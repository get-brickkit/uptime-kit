import { expect, it } from "bun:test";
import postgres from "postgres";
import { prepareDatabase } from "../../db";

/** Fails when another file writes to, or empties, the same database while this one waits. */
export const itOwnsItsDatabase = () =>
    it("owns its database", async () => {
        const sql = postgres(await prepareDatabase(), { max: 1 });
        for (let i = 1; i <= 10; i++) {
            await sql`INSERT INTO organization (id, name, slug, created_at)
                VALUES (${crypto.randomUUID()}, 'o', ${crypto.randomUUID()}, now())`;
            await Bun.sleep(100);
            const [row] = await sql`SELECT count(*)::int AS n FROM organization`;
            expect(row!.n).toBe(i);
        }
        await sql.end();
    }, 60_000);
