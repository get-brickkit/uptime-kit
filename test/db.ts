import { join } from "node:path";
import * as Brick from "@brickkit/core";
import { describe, setDefaultTimeout } from "bun:test";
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

/** A database test shares the machine with Postgres, and on a busy one needs far more than bun's 5 seconds. */
export const DATABASE_TIMEOUT_MS = 60_000;

/**
 * A group of tests that use the database: skipped without one, and given longer. Bun keeps a default timeout for the
 * rest of the file, so this puts bun's own back, and a hanging test outside the group is still noticed after 5 seconds.
 * A `describe` nested inside gets the 5 seconds too.
 */
export function describeDatabase(name: string, tests: () => void): void {
    describe.skipIf(!hasDatabase)(name, () => {
        setDefaultTimeout(DATABASE_TIMEOUT_MS);
        tests();
        setDefaultTimeout(5_000);
    });
}

export async function migrate(url: string, dir: string): Promise<void> {
    const database = Brick.Database("uptime", { postgres: url, max: 1, tables: {} });
    const runtime = ManagedRuntime.make(database.layer);
    try {
        await runtime.runPromise(Brick.migrateDatabase(database, dir));
    } finally {
        await runtime.dispose();
    }
}

// Seconds: long enough for a busy machine, short enough to say soon that the server is silent.
const connect = (url: string) =>
    postgres(url, { max: 1, connect_timeout: Number(process.env.PGCONNECT_TIMEOUT) || 10 });
const adminOf = (url: string) => {
    const admin = new URL(url);
    admin.pathname = "/postgres";
    return admin.toString();
};

/** Ends the run with one line when the test Postgres does not answer, so that no test reads as broken code. */
export async function requireDatabase({ starting = false } = {}): Promise<void> {
    if (!TEST_DATABASE_URL) return;
    const sql = connect(adminOf(TEST_DATABASE_URL));
    try {
        await sql`SELECT 1`;
    } catch (error) {
        const { name, code, message } = error as Error & { code?: string };
        // Once tests run, an error that the server sent, such as "too many clients", shows that it is there.
        if (!starting && name === "PostgresError") return sql.end();
        console.error(
            `Cannot reach the test Postgres at ${new URL(TEST_DATABASE_URL).host} (${code ?? message}). No test ran past this point.`,
        );
        process.exit(1);
    }
    await sql.end();
}

let migrated = false;

export async function prepareDatabase(): Promise<string> {
    const url = TEST_DATABASE_URL!;
    try {
        await emptyDatabase(url);
    } catch (error) {
        // The server may have stopped in the middle of the run.
        await requireDatabase();
        throw error;
    }
    return url;
}

async function emptyDatabase(url: string): Promise<void> {
    if (!migrated) {
        const root = connect(adminOf(url));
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
    const sql = connect(url);
    try {
        const names = Object.values(tables)
            .filter((value) => is(value, PgTable))
            .map((table) => `"${getTableName(table as never)}"`)
            .join(", ");
        await sql.unsafe(`TRUNCATE TABLE ${names} RESTART IDENTITY CASCADE`);
    } finally {
        await sql.end();
    }
}
