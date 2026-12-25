import * as Brick from "@brickkit/core";
import { Effect } from "effect";
import type { DatabaseTls } from "./pg";

export async function migrate(url: string, dir: string, ssl?: DatabaseTls["ssl"]): Promise<void> {
    const database = Brick.Database("uptime", { postgres: url, ssl, max: 1, tables: {} });
    await Effect.runPromise(
        Brick.migrateDatabase(database, dir).pipe(Effect.provide(database.layer)),
    );
    console.log("[uptime] Migrations applied");
}
