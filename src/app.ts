import "./reflect";
import * as Brick from "@brickkit/core";
import { Effect, Layer } from "effect";
import "../_brick/services.gen";
import { appLayer } from "./app-layer";
import { bootstrapAdmin, issueSetupLink } from "./bootstrap";
import { clientIp } from "./client-ip";
import { mountEndpoints } from "./endpoints";
import { migrate } from "./migrate";
import { Auth, Db, Settings } from "./services/uptime/context";
import { cache, databaseUrl, uptime } from "./services/uptime/uptime.service";
import { checkProvider } from "./sso";

const migrations = process.env.UPTIME_MIGRATIONS_DIR;
if (migrations) await migrate(process.env.DATABASE_URL ?? "", migrations);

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

const app = Brick.App({
    services: [uptime],
    storage: cache,
    clientIp,
    layer: Layer.provideMerge(firstUser, live),
    config: { databaseUrl },
    events: { dispatch: { intervalMs: 500 } },
    requestLogging: false,
    docs: false,
});
mountEndpoints(app);

export default app;
