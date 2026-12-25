/**
 * Fills a database with sample data for screenshots and local work, and saves one signed-in browser
 * session for Playwright: `bun scripts/demo.ts [--reset]`.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { count, eq, getTableName, inArray, is, like, ne, not, sql } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { authSecret, createAuth, createTeam } from "../src/auth";
import { member, user } from "../src/auth-schema";
import { createOwner } from "../src/bootstrap";
import * as tables from "../src/db-schema";
import type { Outcome } from "../src/check";
import { combine } from "../src/logic";
import { PROTOCOL } from "../src/protocol";
import {
    channels,
    checks,
    dailyStats,
    incidents,
    locationChecks,
    locations,
    monitors,
    statusPages,
} from "../src/schema";
import { SERVER_LOCATION, SERVER_NAME } from "../web/shared/locations";

export const DEMO_EMAIL = "demo@acme.example";
const MIGRATIONS = join(import.meta.dir, "../drizzle");
/** Every row the script writes has an id that starts so. It deletes only those, and `--reset`. */
const OWN = "demo-%";
const DAY = 86_400_000;
/** Far enough ahead that no monitor is ever due: the sample addresses do not exist. */
const NEVER_DUE = 3650 * DAY;

export interface DemoOptions {
    reset?: boolean;
    baseURL?: string;
    secret?: string;
    password?: string;
    now?: number;
}

export function refusal(database: string, foreign: number, reset: boolean): string | null {
    const disposable = /(^|[_-])(demo|dev|test)([_-]|$)/i.test(database);
    if (reset && !disposable)
        return `--reset empties the database, and "${database}" does not have demo, dev or test as a word in its name, as in uptime_dev.`;
    if (foreign > 0 && !reset)
        return `"${database}" has monitors or users this script did not make. Use an empty database, or --reset (which deletes everything in it).`;
    return null;
}

export async function seed(databaseUrl: string, options: DemoOptions = {}) {
    const {
        reset = false,
        baseURL = "http://localhost:5179",
        password = randomBytes(12).toString("base64url"),
        now = Date.now(),
    } = options;
    // One connection: what is checked, migrated and emptied is one database, whatever the address says.
    const client = postgres(databaseUrl, { max: 1, onnotice: () => {} });
    const db = drizzle({ client });
    try {
        // Looked at before anything is written, migrations included.
        const [found] = await client`
            SELECT current_database() AS name, to_regclass('"user"') AS users,
                to_regclass('monitors') AS monitors,
                to_regclass('drizzle.__drizzle_migrations') AS journal,
                EXISTS (SELECT FROM pg_tables
                    WHERE schemaname NOT IN ('pg_catalog', 'information_schema')) AS used`;
        const name: string = found!.name;
        // Wakebird's database records Wakebird's migrations. Any other with tables is someone else's.
        const ours =
            found!.journal &&
            (
                await client`SELECT 1 FROM drizzle.__drizzle_migrations AS m
                    WHERE to_jsonb(m)->>'name' = ANY(${readdirSync(MIGRATIONS)}) LIMIT 1`
            ).length > 0;
        if (found!.used && !ours)
            throw new Error(
                `"${name}" has tables and is not a Wakebird database. Use an empty database.`,
            );
        let foreign = 0;
        if (found!.users) {
            const [row] = await db
                .select({ n: count() })
                .from(user)
                .where(ne(user.email, DEMO_EMAIL));
            foreign += row!.n;
        }
        if (found!.monitors) {
            const [row] = await db
                .select({ n: count() })
                .from(monitors)
                .where(not(like(monitors.id, OWN)));
            foreign += row!.n;
        }
        const refused = refusal(name, foreign, reset);
        if (refused) throw new Error(refused);

        await migrate(db, { migrationsFolder: MIGRATIONS });
        if (reset) {
            const names = Object.values(tables)
                .filter((value) => is(value, PgTable))
                .map((table) => `"${getTableName(table as never)}"`);
            await db.execute(sql.raw(`TRUNCATE TABLE ${names.join(", ")} CASCADE`));
        }

        const auth = createAuth({
            db,
            secret: options.secret ?? authSecret(),
            baseURL,
            selfHosted: true,
            sendMail: async () => {},
        });
        let [me] = await db.select({ id: user.id }).from(user).where(eq(user.email, DEMO_EMAIL));
        if (!me) {
            const first = { email: DEMO_EMAIL, password, name: "demo", team: "Acme" };
            await createOwner(auth, db, first);
            [me] = await db.select({ id: user.id }).from(user);
        }
        const context = await auth.$context;
        await context.internalAdapter.updatePassword(me.id, await context.password.hash(password));
        const teamOf = () =>
            db
                .select({ id: member.organizationId })
                .from(member)
                .where(eq(member.userId, me.id))
                .limit(1);
        if ((await teamOf()).length === 0) await createTeam(auth, "Acme", me.id);
        const [team] = await teamOf();

        await db.transaction((tx) => writeSample(tx, team!.id, now));

        const signedIn = await auth.api.signInEmail({
            body: { email: DEMO_EMAIL, password },
            asResponse: true,
        });
        if (!signedIn.ok) throw new Error(`Could not sign in: ${await signedIn.text()}`);
        return { email: DEMO_EMAIL, password, state: storageState(signedIn, baseURL, now) };
    } finally {
        await client.end();
    }
}

/** The session cookie in the shape of Playwright's `storageState`. */
function storageState(response: Response, baseURL: string, now: number) {
    const cookies = response.headers.getSetCookie().map((line) => {
        const [pair = "", ...attributes] = line.split(";").map((part) => part.trim());
        const at = pair.indexOf("=");
        const maxAge = attributes.find((a) => /^max-age=/i.test(a))?.split("=")[1];
        return {
            name: pair.slice(0, at),
            value: pair.slice(at + 1),
            domain: new URL(baseURL).hostname,
            path: "/",
            expires: maxAge ? Math.floor(now / 1000) + Number(maxAge) : -1,
            httpOnly: attributes.some((a) => /^httponly$/i.test(a)),
            secure: attributes.some((a) => /^secure$/i.test(a)),
            sameSite: "Lax" as const,
        };
    });
    return { cookies, origins: [] };
}

const MONITORS = [
    ["demo-m1", "Website", "http", "https://acme.example", "App", 118, 60, "up"],
    ["demo-m2", "API", "http", "https://api.acme.example/health", "App", 64, 30, "up"],
    ["demo-m3", "Checkout", "http", "https://checkout.acme.example/health", "App", 212, 30, "down"],
    ["demo-m4", "Docs", "http", "https://docs.acme.example", "App", 91, 60, "up"],
    ["demo-m5", "Postgres", "tcp", "db.acme.example", "Infrastructure", 9, 30, "up"],
    [
        "demo-m6",
        "Live updates",
        "websocket",
        "wss://live.acme.example/socket",
        "Infrastructure",
        47,
        60,
        "up",
    ],
    ["demo-m7", "TLS certificate", "cert", "https://acme.example", "Infrastructure", 38, 60, "up"],
    ["demo-m8", "DNS", "dns", "acme.example", "Infrastructure", 14, 60, "up"],
] as const;

const failedInLastDay = (id: string, checksAgo: number) =>
    (id === "demo-m3" && (checksAgo <= 8 || (checksAgo >= 1310 && checksAgo <= 1322))) ||
    (id === "demo-m2" && checksAgo >= 700 && checksAgo <= 703);

/** Where Checkout is checked from, and how its response time there compares. The outage now is not seen by the server. */
const LOCATIONS = [
    [SERVER_LOCATION, SERVER_NAME, 0.6],
    ["demo-l1", "Frankfurt", 0.8],
    ["demo-l2", "Mumbai", 1.6],
] as const;
const DOWN = "status 503 is outside 200-399";

/** The parts of one HTTP check, which add up to its response time. */
const timingOf = (latencyMs: number) => {
    const [dnsMs, connectMs, tlsMs, downloadMs] = [0.06, 0.14, 0.2, 0.08].map((share) =>
        Math.round(latencyMs * share),
    ) as [number, number, number, number];
    const waitMs = latencyMs - dnsMs - connectMs - tlsMs - downloadMs;
    return { dnsMs, connectMs, tlsMs, waitMs, downloadMs };
};

const BAD_DAYS = [
    ["demo-m3", 0, 40],
    ["demo-m3", 17, 91],
    ["demo-m3", 18, 94],
    ["demo-m3", 52, 196],
    ["demo-m1", 41, 25],
    ["demo-m2", 9, 30],
    ["demo-m2", 63, 30],
    ["demo-m6", 28, 18],
] as const;

async function writeSample(db: any, orgId: string, now: number) {
    const ids = MONITORS.map(([id]) => id);
    for (const table of [checks, dailyStats, incidents, locationChecks])
        await db.delete(table).where(inArray(table.monitorId, ids));
    for (const table of [monitors, channels, statusPages, locations])
        await db.delete(table).where(like(table.id, OWN));

    await db.insert(channels).values([
        {
            id: "demo-c1",
            orgId,
            name: "#ops",
            kind: "slack",
            config: { url: "https://hooks.slack.com/services/T000/B000/sample" },
        },
        {
            id: "demo-c2",
            orgId,
            name: "On call",
            kind: "email",
            config: { email: "oncall@acme.example" },
        },
    ]);

    await db.insert(locations).values(
        LOCATIONS.filter(([id]) => id !== SERVER_LOCATION).map(([id, name], i) => ({
            id,
            orgId,
            name,
            // Nobody has the token, so nothing can call in as this location.
            tokenHash: randomBytes(32).toString("hex"),
            protocol: PROTOCOL,
            lastSeenAt: now + NEVER_DUE,
            createdAt: now - 60 * DAY + i,
        })),
    );

    let seedValue = 42;
    const random = () => (seedValue = (seedValue * 48_271) % 2_147_483_647) / 2_147_483_647;

    for (const [i, [id, name, type, address, group, base, interval, state]] of MONITORS.entries()) {
        const url = address.includes("://") ? address : "";
        const located = id === "demo-m3";
        await db.insert(monitors).values({
            id,
            orgId,
            name,
            type,
            url,
            host: url ? "" : address,
            port: type === "tcp" ? 5432 : 0,
            group,
            intervalSec: interval,
            state,
            failures: state === "down" ? 9 : 0,
            failingSince: state === "down" ? now - 260_000 : null,
            lastCheckedAt: now + NEVER_DUE,
            createdAt: now - 90 * DAY + i,
            channelIds: ["demo-c1", "demo-c2"],
            locationIds: located ? LOCATIONS.map(([location]) => location) : [],
            votes: located
                ? Object.fromEntries(LOCATIONS.map(([location]) => [location, null]))
                : {},
        });
        const seen: (typeof locationChecks.$inferInsert)[] = [];
        const rows = Array.from({ length: DAY / 1000 / interval }, (_, g) => {
            const ok = !failedInLastDay(id, g);
            const wave = 0.18 * Math.sin(g / 211) + 0.12 * Math.sin(g / 37);
            const spike = random() < 0.012 ? 1.6 : 0;
            const latencyMs = Math.max(
                3,
                Math.round(base * (1 + wave + 0.22 * (random() - 0.4) + spike)),
            );
            const checkedAt = now - 3000 - g * interval * 1000;
            const outcome = (up: boolean, ms: number): Outcome => ({
                ok: up,
                status: type === "http" ? (up ? 200 : 503) : null,
                latencyMs: ms,
                certDaysLeft: url.startsWith("https") ? 61 : null,
                error: up ? null : DOWN,
                timing: type === "http" ? timingOf(ms) : null,
            });
            const row = ({ timing, ...rest }: Outcome) => ({
                id: `${id}-${g}`,
                monitorId: id,
                ...rest,
                ...timing,
            });
            if (!located) return { ...row(outcome(ok, latencyMs)), checkedAt };
            const reports = LOCATIONS.map(([locationId, name, share]) => ({
                locationId,
                name,
                outcome: outcome(
                    ok || (g <= 8 && locationId === SERVER_LOCATION),
                    Math.round(latencyMs * share),
                ),
            }));
            for (const { locationId, outcome: one } of reports)
                seen.push({
                    ...row(one),
                    id: `${id}-${g}-${locationId}`,
                    locationId,
                    roundAt: checkedAt,
                    leasedAt: checkedAt,
                    reportedAt: checkedAt,
                });
            return { ...row(combine("most", reports)!), checkedAt };
        });
        for (let from = 0; from < rows.length; from += 1000)
            await db.insert(checks).values(rows.slice(from, from + 1000));
        for (let from = 0; from < seen.length; from += 1000)
            await db.insert(locationChecks).values(seen.slice(from, from + 1000));
        await db.insert(dailyStats).values(
            Array.from({ length: 90 }, (_, ago) => {
                const day = new Date(now - ago * DAY).toISOString().slice(0, 10);
                const total = DAY / 1000 / interval;
                const [, , failedChecks = 0] =
                    BAD_DAYS.find(([monitor, daysAgo]) => monitor === id && daysAgo === ago) ?? [];
                return {
                    id: `${id}:${day}`,
                    monitorId: id,
                    day,
                    total,
                    up: total - failedChecks,
                    latencySum: total * base,
                };
            }),
        );
    }

    await db.insert(incidents).values(
        (
            [
                [
                    "demo-i1",
                    "demo-m3",
                    260_000,
                    null,
                    `Down from Frankfurt and Mumbai, up from This server: ${DOWN}`,
                ],
                [
                    "demo-i2",
                    "demo-m3",
                    39_600_000,
                    390_000,
                    `Down from This server, Frankfurt and Mumbai: ${DOWN}`,
                ],
                ["demo-i3", "demo-m3", 1_468_800_000, 1_500_000, "timed out after 10s"],
                ["demo-i4", "demo-m2", 21_000_000, 120_000, DOWN],
                ["demo-i5", "demo-m1", 3_542_400_000, 1_500_000, "connection refused"],
            ] as const
        ).map(([id, monitorId, ago, durationMs, reason]) => ({
            id,
            orgId,
            monitorId,
            startedAt: now - ago,
            resolvedAt: durationMs === null ? null : now - ago + durationMs,
            durationMs,
            reason,
        })),
    );

    await db.insert(statusPages).values({
        id: "demo-p1",
        orgId,
        slug: "acme",
        title: "Acme status",
        description: "Live status of the Acme website, API and checkout.",
        groups: [
            { name: "App", monitorIds: ["demo-m1", "demo-m2", "demo-m3", "demo-m4"] },
            { name: "Infrastructure", monitorIds: ["demo-m5", "demo-m6"] },
        ],
    });
}

if (import.meta.main) {
    try {
        const { values } = parseArgs({ options: { reset: { type: "boolean" } } });
        const databaseUrl = process.env.DATABASE_URL;
        if (!databaseUrl) throw new Error("Set DATABASE_URL (see .env.example).");
        const { email, password, state } = await seed(databaseUrl, {
            reset: values.reset,
            baseURL: process.env.BASE_URL || undefined,
            password: process.env.DEMO_PASSWORD || undefined,
        });
        const file = ".data/demo-session.json";
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify(state, null, 4), { mode: 0o600 });
        console.log(`Sample data is in. Sign in as ${email} with the password ${password}`);
        console.log(`A signed-in session for Playwright's storageState is in ${file}`);
    } catch (error) {
        console.error(error instanceof Error ? error.message : error);
        process.exit(1);
    }
}
