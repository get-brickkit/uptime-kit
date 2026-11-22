import { defineDatabase, migrateDatabase } from "@brickkit/core";
import { Effect } from "effect";

/** Applies the migrations in `dir` to `url`, as `bun run db:migrate` does, without drizzle-kit. Applied ones are skipped. */
export async function migrate(url: string, dir: string): Promise<void> {
    const database = defineDatabase({ name: "uptime", postgres: url, max: 1, tables: {} });
    // The database's layer closes the connection when the program ends.
    await Effect.runPromise(migrateDatabase(database, dir).pipe(Effect.provide(database.layer)));
    console.log("[uptime] Migrations applied");
}
