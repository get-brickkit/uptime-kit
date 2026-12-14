import { join } from "node:path";
import { defineDatabase, migrateDatabase } from "@brickkit/core";
import { getTableName, is } from "drizzle-orm";
import { ManagedRuntime } from "effect";
import { PgTable } from "drizzle-orm/pg-core";
import postgres from "postgres";
import * as tables from "../src/db-schema";

const candidate = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const nameOf = (url: string) => new URL(url).pathname.replace(/^\//, "");
export const TEST_DATABASE_URL =
    candidate && (process.env.TEST_DATABASE_URL || /test/i.test(nameOf(candidate)))
        ? candidate
        : undefined;
export const hasDatabase = TEST_DATABASE_URL !== undefined;

export async function migrate(url: string, dir: string): Promise<void> {
    const database = defineDatabase({ postgres: url, max: 1, tables: {} });
    const runtime = ManagedRuntime.make(database.layer);
    try {
        await runtime.runPromise(migrateDatabase(database, dir));
    } finally {
        await runtime.dispose();
    }
}

let migrated = false;

export async function prepareDatabase(): Promise<string> {
    const url = TEST_DATABASE_URL!;
    if (!migrated) {
        const admin = new URL(url);
        admin.pathname = "/postgres";
        const root = postgres(admin.toString(), { max: 1 });
        try {
            const found = await root`SELECT 1 FROM pg_database WHERE datname = ${nameOf(url)}`;
            if (found.length === 0)
                await root.unsafe(`CREATE DATABASE "${nameOf(url).replaceAll('"', '""')}"`);
        } finally {
            await root.end();
        }
        await migrate(url, join(import.meta.dir, "../drizzle"));
        migrated = true;
    }
    const sql = postgres(url, { max: 1 });
    try {
        const names = Object.values(tables)
            .filter((value) => is(value, PgTable))
            .map((table) => `"${getTableName(table as never)}"`)
            .join(", ");
        await sql.unsafe(`TRUNCATE TABLE ${names} RESTART IDENTITY CASCADE`);
    } finally {
        await sql.end();
    }
    return url;
}
