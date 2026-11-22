import "./reflect";
import { bootstrapAdmin } from "./bootstrap";
import { createMonitorApp } from "./create-app";
import { migrate } from "./migrate";

// The image sets UPTIME_MIGRATIONS_DIR, so the database is up to date before anything reads it.
const migrations = process.env.UPTIME_MIGRATIONS_DIR;
if (migrations) await migrate(process.env.DATABASE_URL ?? "", migrations);

const { app, auth, db, edition } = createMonitorApp({});

// Before the server listens, so the first user exists when the first request arrives.
if (edition === "self-hosted")
    await bootstrapAdmin(auth, db).catch((error) =>
        console.error("[uptime] Could not create the first user:", error),
    );

export default app;
