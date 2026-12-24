import * as Brick from "@brickkit/core";
import { Effect } from "effect";

export async function migrate(url: string, dir: string): Promise<void> {
    const database = Brick.Database("uptime", { postgres: url, max: 1, tables: {} });
    await Effect.runPromise(
        Brick.migrateDatabase(database, dir).pipe(Effect.provide(database.layer)),
    );
    console.log("[uptime] Migrations applied");
}
