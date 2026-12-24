import "./reflect";
import * as Brick from "@brickkit/core";
import { bootstrapAdmin } from "./bootstrap";
import { createMonitorApp } from "./create-app";
import { migrate } from "./migrate";

const migrations = process.env.UPTIME_MIGRATIONS_DIR;
if (migrations) await migrate(process.env.DATABASE_URL ?? "", migrations);

const monitor = createMonitorApp({});
const app = Brick.App(monitor.appOptions);
monitor.mountEndpoints(app);
const { auth, db, edition } = monitor;

if (edition === "self-hosted")
    await bootstrapAdmin(auth, db).catch((error) =>
        console.error("[uptime] Could not create the first user:", error),
    );

export default app;
