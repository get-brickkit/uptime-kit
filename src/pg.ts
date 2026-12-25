import * as PgPool from "@effect/sql-pg/PgPool";
import { effectPgCodecs } from "drizzle-orm/effect-postgres/codecs";
import { drizzle } from "drizzle-orm/pg-proxy";
import { Effect, type Redacted } from "effect";

const SSL_MODES = ["disable", "allow", "prefer", "require", "verify-ca", "verify-full"];

/**
 * The driver reads `sslmode` in the address and ignores `ssl=true` and PGSSLMODE, which also turned encryption on up
 * to 0.1.5. Ignored, they would leave the connection open to read, so they become the `sslmode` they stand for.
 */
export function withSslMode(
    address: string,
    env: Record<string, string | undefined> = process.env,
) {
    if (!URL.canParse(address)) return address;
    const url = new URL(address);
    const ssl = url.searchParams.get("ssl") ?? (env.PGSSLMODE || env.PGSSL);
    if (!ssl || ssl === "false" || url.searchParams.has("sslmode")) return address;
    url.searchParams.set("sslmode", SSL_MODES.includes(ssl) ? ssl : "require");
    return url.href;
}

/**
 * Drizzle with Promises, over the Postgres driver that Brick uses, so the executable holds one driver and not two.
 * It has no `transaction`: writes that need one go through Brick's database.
 */
export const openDatabase = (url: Redacted.Redacted, maxConnections: number) =>
    Effect.map(PgPool.make({ url, maxConnections }), (pool) =>
        drizzle(
            (query, params, method) =>
                Effect.runPromise(
                    pool
                        .use((connection): Effect.Effect<{ rows: any[] }, any> =>
                            method === "all"
                                ? Effect.map(connection.queryValues(query, params), (rows) => ({
                                      rows: rows as any[],
                                  }))
                                : Effect.map(connection.query(query, params), (result) => ({
                                      // better-auth counts the rows it changed by `rowCount`.
                                      rows: Object.assign([...result.rows], {
                                          rowCount: result.rowCount,
                                      }),
                                  })),
                        )
                        // The error of Postgres itself, whose `code` callers read.
                        .pipe(Effect.mapError((error) => error.reason?.cause ?? error)),
                ),
            { codecs: effectPgCodecs },
        ),
    );
