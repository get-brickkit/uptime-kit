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

/** Whether the server takes TLS: its answer to an SSLRequest, which is one letter. */
const offersTls = (host: string, port: number) =>
    new Promise<boolean>((resolve) => {
        const socket = connect({ host, port, timeout: 5_000 });
        const end = (offers: boolean) => {
            socket.destroy();
            resolve(offers);
        };
        socket.once("connect", () => socket.write(Buffer.from([0, 0, 0, 8, 4, 210, 22, 47])));
        socket.once("data", (answer) => end(answer[0] === 83));
        // The connection itself then fails, and says why.
        socket.once("error", () => end(false));
        socket.once("timeout", () => end(false));
        socket.once("close", () => resolve(false));
    });

/**
 * How to encrypt the connection. The driver reads only `sslmode` in the address, and always verifies. The driver up to
 * 0.1.5 also read `ssl`, `sslrootcert`, `sslcert`, `sslkey`, PGSSLMODE and PGSSL, and verified only for some of them. An
 * install that uses one must neither lose its encryption nor stop starting, so each means here what it meant there.
 */
export async function databaseTls(address: string, env: Env = process.env): Promise<DatabaseTls> {
    // The driver's own error repeats the address, and so the password.
    if (!URL.canParse(address))
        throw new Error(
            "DATABASE_URL is not a valid address: postgresql://user:password@host:5432/name",
        );
    const url = new URL(address);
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
    const root = file.ca ?? (env.NODE_EXTRA_CA_CERTS || "system");
    if (mode === "true" || mode === "verify-full" || (mode === "verify-ca" && !file.ca))
        return {
            ssl: hasFile ? files : true,
            pgDump: { PGSSLMODE: "verify-full", PGSSLROOTCERT: root, ...pgFiles },
        };
    // A certificate authority of their own proves the server. Its name is only checked by verify-full.
    if (file.ca)
        return {
            ssl: { ...files, checkServerIdentity: () => undefined },
            pgDump: { PGSSLMODE: "verify-ca", PGSSLROOTCERT: file.ca, ...pgFiles },
        };
    const optional = mode === "prefer" || mode === "allow";
    // The driver knows what `sslmode` in the address means, and always verified for it.
    if (written && !hasFile) return { pgDump: { PGSSLMODE: mode } };
    if (
        optional &&
        !(await offersTls(
            get("host") ?? url.hostname.replace(/^\[|\]$/g, ""),
            Number(get("port") ?? url.port) || 5432,
        ))
    )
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
    Effect.map(PgPool.make({ url, maxConnections, ssl }), (pool) => {
        const db = queriesOn((use) => Effect.runPromise(pool.use(use).pipe(postgresError)));
        /** On one connection from BEGIN to COMMIT, so a lock and `SET LOCAL` hold for every statement of `run`. */
        const transaction = <A>(run: (tx: any) => Promise<A>): Promise<A> =>
            Effect.runPromise(
                pool
                    .use((connection) => {
                        const tx = Object.assign(
                            queriesOn((use) =>
                                Effect.runPromise(use(connection).pipe(postgresError)),
                            ),
                            {
                                transaction: () =>
                                    Promise.reject(
                                        new Error(
                                            "A transaction inside a transaction is not supported",
                                        ),
                                    ),
                            },
                        );
                        const say = (statement: string) => connection.query(statement, []);
                        return Effect.gen(function* () {
                            yield* say("begin");
                            const result = yield* Effect.tryPromise({
                                try: () => run(tx),
                                catch: (error) => error,
                            }).pipe(
                                Effect.tapError(() =>
                                    // A connection that cannot roll back must not be given to the next caller.
                                    say("rollback").pipe(
                                        Effect.catch(() => pool.invalidate(connection)),
                                    ),
                                ),
                            );
                            yield* say("commit").pipe(
                                Effect.tapError(() => pool.invalidate(connection)),
                            );
                            return result;
                        });
                    })
                    .pipe(postgresError),
            );
        return Object.assign(db, { transaction });
    });
