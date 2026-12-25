import { join } from "node:path";
import * as Brick from "@brickkit/core";
import * as bunTest from "bun:test";
import { describe, mock } from "bun:test";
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

// Bun cannot be asked what limit a file set for itself, so each call of setDefaultTimeout is noted on its way.
const ownTimeouts = new Map<string, number>();
const setTimeoutFromHere = bunTest.setDefaultTimeout;
mock.module("bun:test", () => ({
    ...bunTest,
    setDefaultTimeout: (ms: number) => {
        ownTimeouts.set(Bun.main, ms);
        setTimeoutFromHere(ms);
    },
}));

/**
 * A group of tests that use the database: skipped without one, and given longer. Bun keeps a default timeout for the
 * rest of the file, so this puts back the file's own, or bun's 5 seconds. A `describe` nested inside gets that too.
 */
export function describeDatabase(name: string, tests: () => void): void {
    describe.skipIf(!hasDatabase)(name, () => {
        setTimeoutFromHere(DATABASE_TIMEOUT_MS);
        tests();
        setTimeoutFromHere(ownTimeouts.get(Bun.main) ?? 5_000);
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
const options = () => ({ max: 1, connect_timeout: Number(process.env.PGCONNECT_TIMEOUT) || 10 });
const connect = (url: string) => postgres(url, options());
const adminOf = (url: string) => {
    const admin = new URL(url);
    admin.pathname = "/postgres";
    return admin.toString();
};

const theServer = () => `test Postgres at ${new URL(TEST_DATABASE_URL!).host}`;
function stopRun(why: string): never {
    console.error(`${why} No test ran past this point.`);
    process.exit(1);
}
const stopFor = (error: Error & { code?: string }) =>
    stopRun(
        error.name === "PostgresError"
            ? `The ${theServer()} refused: ${error.message} (${error.code}).`
            : `Cannot reach the ${theServer()} (${error.code ?? error.message}).`,
    );

/** Ends the run with one line when the test Postgres does not answer, so that no test reads as broken code. */
export async function requireDatabase(): Promise<void> {
    if (!TEST_DATABASE_URL) return;
    const sql = connect(adminOf(TEST_DATABASE_URL));
    try {
        await sql`SELECT 1`;
    } catch (error) {
        // An error that the server sent, such as "too many clients", shows that it is there.
        if ((error as Error).name !== "PostgresError") stopFor(error as Error);
    }
    await sql.end();
}

/** Checks the test Postgres before the first test and for as long as the run lasts. */
export async function watchDatabase(): Promise<void> {
    if (!TEST_DATABASE_URL) return;
    let ready = false;
    // Held open: a server that stops or restarts closes it at once, however soon it is back.
    const held = postgres(adminOf(TEST_DATABASE_URL), {
        ...options(),
        max_lifetime: null,
        onclose: () => {
            if (ready)
                stopRun(`The ${theServer()} closed the connection: it stopped or restarted.`);
        },
    });
    await held`SELECT 1`.catch(stopFor);
    ready = true;
    setInterval(() => {
        // Keeps the held connection from being closed as idle.
        held`SELECT 1`.catch(() => {});
        // Queries to a server that stops answering wait for good, so it is also asked with a new connection.
        requireDatabase();
    }, 2_000).unref();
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
