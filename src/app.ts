import "./reflect";
import * as Brick from "@brickkit/core";
import { Effect, Layer, Redacted } from "effect";
import { existsSync } from "node:fs";
import { join } from "node:path";
import "../_brick/services.gen";
import { appLayer } from "./app-layer";
import { bootstrapAdmin, issueSetupLink } from "./bootstrap";
import { clientIp } from "./client-ip";
import { mountEndpoints, staticDirFromEnv } from "./endpoints";
import { migrate } from "./migrate";
import { ignoredDatabase } from "./pg";
import { runWorker } from "./worker";
import { Auth, Db, Settings } from "./services/uptime/context";
import { cache, databaseUrl, tls, uptime } from "./services/uptime/uptime.service";
import { checkProvider } from "./sso";

// A location runs from the same image and stops here: no database, no open port. It never returns.
if (process.env.WAKEBIRD_ROLE === "worker") await runWorker();

// The image sets the folder. `brick start` in a checkout uses ./drizzle. `brick dev` and the code generators
// also import this file, and must not migrate.
const migrations =
    process.env.UPTIME_MIGRATIONS_DIR ??
    (process.argv[2] === "start" && existsSync("drizzle") ? "drizzle" : undefined);
if (migrations) {
    const address = Redacted.value(await Effect.runPromise(databaseUrl));
    for (const warning of [tls.warning, ignoredDatabase(address)])
        if (warning) console.warn(warning);
    await migrate(address, migrations, tls.ssl);
}

const live = appLayer();

const firstUser = Layer.effectDiscard(
    Effect.gen(function* () {
        const { edition, baseURL, sso } = yield* Settings;
        void checkProvider(sso);
        if (edition !== "self-hosted") return;
        const auth = yield* Auth;
        const db = yield* Db;
        yield* Effect.promise(() =>
            bootstrapAdmin(auth, db)
                .then((made) => (made === "created" ? undefined : issueSetupLink(db, baseURL)))
                .catch((error) =>
                    console.error("[uptime] Could not set up the first account:", error),
                ),
        );
    }),
);

const noPages = Layer.effectDiscard(
    Effect.sync(() => {
        const dir = staticDirFromEnv();
        if (!dir || !existsSync(join(dir, "index.html")))
            console.warn(
                "[uptime] This port serves no web pages, only the API: run `bun run build`, or set UPTIME_STATIC_DIR. In development, `bun run dev` serves them on :5179.",
            );
    }),
);

const app = Brick.App({
    services: [uptime],
    storage: cache,
    clientIp,
    layer: Layer.provideMerge(Layer.merge(firstUser, noPages), live),
    config: { databaseUrl },
    events: { dispatch: { intervalMs: 500 } },
    requestLogging: false,
    docs: false,
});
mountEndpoints(app);

export default app;
