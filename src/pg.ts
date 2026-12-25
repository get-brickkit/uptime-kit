import * as PgPool from "@effect/sql-pg/PgPool";
import { effectPgCodecs } from "drizzle-orm/effect-postgres/codecs";
import { drizzle } from "drizzle-orm/pg-proxy";
import { Effect, type Redacted } from "effect";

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
