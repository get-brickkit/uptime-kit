import { readFileSync } from "node:fs";
import { connect } from "node:net";
import type { ConnectionOptions } from "node:tls";
import type { PgConnection } from "@effect/sql-pg/PgConnection";
import * as PgPool from "@effect/sql-pg/PgPool";
import { effectPgCodecs } from "drizzle-orm/effect-postgres/codecs";
import { drizzle } from "drizzle-orm/pg-proxy";
import { Effect, type Redacted } from "effect";

type Env = Record<string, string | undefined>;

export interface DatabaseTls {
    /** For the driver. Left out where the `sslmode` of the address already says it all. */
    ssl?: boolean | ConnectionOptions;
    /** The same for `pg_dump`, which does not read our address. */
    pgDump: Record<string, string>;
    warning?: string;
}

const UNVERIFIED =
    "[uptime] The database connection is encrypted, but nobody checks that the server is really yours. To check it, use sslmode=verify-full in DATABASE_URL, with sslrootcert=<file> for a certificate of your own.";

/**
 * Whether the server takes TLS: its answer to an SSLRequest, which is one letter. Only a plain no counts as one. After
 * silence or an error the connection asks for TLS, so a slow start never leaves it open to read.
 */
const offersTls = (host: string, port: number) =>
    new Promise<boolean>((resolve) => {
        const socket = connect({ host, port, timeout: 5_000 });
        const end = (offers: boolean) => {
            socket.destroy();
            resolve(offers);
        };
        socket.once("connect", () => socket.write(Buffer.from([0, 0, 0, 8, 4, 210, 22, 47])));
        socket.once("data", (answer) => end(answer.toString("latin1", 0, 1) !== "N"));
        for (const event of ["error", "timeout", "close"]) socket.once(event, () => end(true));
    });

/** Its error does not repeat the address, which holds the password. The driver's own does. */
function databaseAddress(address: string): URL {
    if (!URL.canParse(address))
        throw new Error(
            "DATABASE_URL is not a valid address: postgresql://user:password@host:5432/name",
        );
    return new URL(address);
}

/** Where the driver connects: `host`, `port`, `user`, `password` and `dbname` after the `?` win over the rest. */
export function databaseTarget(address: string) {
    const url = databaseAddress(address);
    const get = (name: string) => url.searchParams.getAll(name).at(-1);
    return {
        host:
            get("host") ??
            (decodeURIComponent(url.hostname).replace(/^\[|\]$/g, "") || "localhost"),
        port: Number(get("port") ?? url.port) || 5432,
        user:
            get("user") ??
            (decodeURIComponent(url.username) || (process.env.USER ?? process.env.USERNAME ?? "")),
        password: get("password") ?? decodeURIComponent(url.password),
        database: get("dbname") ?? decodeURIComponent(url.pathname.slice(1)),
    };
}

/**
 * What to log about `database=`, which the driver up to 0.1.5 read and the migrations never did. An install that works
 * keeps its data where the migrations put it, so nobody may be led to write the other name into the path.
 */
export function ignoredDatabase(address: string): string | undefined {
    const { searchParams } = databaseAddress(address);
    if (!searchParams.has("database")) return undefined;
    const { database } = databaseTarget(address);
    const used = !database
        ? "the database that has the name of the database user"
        : `the database ${JSON.stringify(database)} from ${searchParams.has("dbname") ? '"dbname="' : "the path"}`;
    return `[uptime] "database=" in DATABASE_URL is ignored. Wakebird uses ${used}. Take "database=" out, and change nothing else in the address.`;
}

/**
 * How to encrypt the connection. The driver reads only `sslmode` in the address, and always verifies. The driver up to
 * 0.1.5 also read `ssl`, `sslrootcert`, `sslcert`, `sslkey`, PGSSLMODE and PGSSL, and verified only for some of them. An
 * install that uses one must neither lose its encryption nor stop starting, so each means here what it meant there.
 */
export async function databaseTls(address: string, env: Env = process.env): Promise<DatabaseTls> {
    const url = databaseAddress(address);
    const get = (name: string) => url.searchParams.get(name) || undefined;
    const system = get("sslrootcert") === "system";
    const file = {
        ca: system ? undefined : get("sslrootcert"),
        cert: get("sslcert"),
        key: get("sslkey"),
    };
    const hasFile = Boolean(file.ca || file.cert || file.key);
    const written = get("sslmode");
    const mode = system
        ? "verify-full"
        : (written ??
          get("ssl") ??
          (env.PGSSLMODE || env.PGSSL || (hasFile ? "require" : undefined)));
    if (!mode) return { pgDump: {} };
    if (mode === "disable" || mode === "false")
        return { ssl: false, pgDump: { PGSSLMODE: "disable" } };

    const files: ConnectionOptions = {
        ...(file.ca && { ca: readFileSync(file.ca) }),
        ...(file.cert && { cert: readFileSync(file.cert) }),
        ...(file.key && { key: readFileSync(file.key) }),
    };
    const pgFiles = {
        ...(file.cert && { PGSSLCERT: file.cert }),
        ...(file.key && { PGSSLKEY: file.key }),
    };
    if (mode === "true" || mode === "verify-full" || (mode === "verify-ca" && !file.ca))
        return {
            ssl: hasFile ? files : true,
            pgDump: { PGSSLMODE: "verify-full", PGSSLROOTCERT: file.ca ?? "system", ...pgFiles },
        };
    // A certificate authority of their own proves the server. Its name is only checked by verify-full.
    if (file.ca)
        return {
            ssl: { ...files, checkServerIdentity: () => undefined },
            pgDump: { PGSSLMODE: "verify-ca", PGSSLROOTCERT: file.ca, ...pgFiles },
        };
    const optional = mode === "prefer" || mode === "allow";
    // The driver knows what `sslmode` in the address means, and always verified for it. It does not read the files.
    if (written && !hasFile) return { pgDump: { PGSSLMODE: mode } };
    if (written && !optional) return { ssl: files, pgDump: { PGSSLMODE: mode, ...pgFiles } };
    const { host, port } = databaseTarget(address);
    // A path is a Unix socket, where Postgres never takes TLS.
    if (optional && (host.startsWith("/") || !(await offersTls(host, port))))
        return { ssl: false, pgDump: { PGSSLMODE: mode, ...pgFiles } };
    return {
        ssl: { ...files, rejectUnauthorized: false },
        pgDump: { PGSSLMODE: optional ? mode : "require", ...pgFiles },
        warning: UNVERIFIED,
    };
}

/** The error of Postgres itself, whose `code` callers read. */
const postgresError = Effect.mapError((error: any) => error?.reason?.cause ?? error);

const queriesOn = (
    run: <A>(use: (connection: PgConnection) => Effect.Effect<A, any>) => Promise<A>,
) =>
    drizzle(
        (query, params, method) =>
            run((connection): Effect.Effect<{ rows: any[] }, any> =>
                method === "all"
                    ? Effect.map(connection.queryValues(query, params), (rows) => ({
                          rows: rows as any[],
                      }))
                    : Effect.map(connection.query(query, params), (result) => ({
                          // better-auth counts the rows it changed by `rowCount`.
                          rows: Object.assign([...result.rows], { rowCount: result.rowCount }),
                      })),
            ),
        { codecs: effectPgCodecs },
    );

/** Drizzle with Promises, over the Postgres driver that Brick uses, so the executable holds one driver and not two. */
export const openDatabase = (
    url: Redacted.Redacted,
    maxConnections: number,
    ssl?: DatabaseTls["ssl"],
) =>
    // Without keep-alive, a firewall can drop an idle connection and nobody here hears of it.
    Effect.map(PgPool.make({ url, maxConnections, ssl, keepAlive: "60 seconds" }), (pool) => {
        const db = queriesOn((use) => Effect.runPromise(pool.use(use).pipe(postgresError)));

        /**
         * On one connection from BEGIN to COMMIT, so a lock and `SET LOCAL` hold for every statement of `run`. It saves all
         * of them or rejects, also when `run` catches the error of a statement: Postgres undoes everything after one.
         */
        const transaction = async <A>(run: (tx: any) => Promise<A>): Promise<A> => {
            let ended = false;
            let failed: { error: any } | undefined;
            const inside = (connection: PgConnection) =>
                Object.assign(
                    queriesOn(async (use) => {
                        // By now the connection may be in the transaction of somebody else.
                        if (ended) throw new Error("The transaction has ended");
                        try {
                            return await Effect.runPromise(use(connection).pipe(postgresError));
                        } catch (error) {
                            failed ??= { error };
                            throw error;
                        }
                    }),
                    {
                        transaction: () =>
                            Promise.reject(
                                new Error("A transaction inside a transaction is not supported"),
                            ),
                    },
                );
            const work = async (connection: PgConnection) => {
                try {
                    const result = await run(inside(connection));
                    if (failed) throw failed.error;
                    return result;
                } finally {
                    ended = true;
                }
            };
            return Effect.runPromise(
                pool
                    .use((connection) => {
                        const say = (statement: string) => connection.query(statement, []);
                        // A connection that cannot end its transaction must not be given to the next caller.
                        const drop = () => pool.invalidate(connection);
                        return Effect.gen(function* () {
                            yield* say("begin");
                            const result = yield* Effect.tryPromise({
                                try: () => work(connection),
                                catch: (error) => error,
                            }).pipe(
                                Effect.tapError(() => say("rollback").pipe(Effect.catch(drop))),
                            );
                            const { command } = yield* say("commit").pipe(Effect.tapError(drop));
                            // A statement that `run` did not wait for can fail after it returned.
                            if (command !== "COMMIT")
                                yield* Effect.fail(
                                    failed?.error ??
                                        new Error("Postgres rolled the transaction back"),
                                );
                            return result;
                        });
                    })
                    .pipe(postgresError),
            );
        };
        return Object.assign(db, { transaction });
    });
