import {
    BadRequest,
    BrickError,
    brick,
    Conflict,
    createMcpHandler,
    createMcpRegistry,
    crud,
    defineDatabase,
    defineMiddleware,
    defineSchedule,
    defineService,
    defineStorage,
    Forbidden,
    HTTP_METHODS as ALL_METHODS,
    memory,
    NotFound,
    redis,
    Unauthorized,
    UploadedFile,
    useService,
    type DispatchOptions,
} from "@brickkit/core";
import { and, asc, eq, inArray, isNotNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { join, normalize, sep } from "node:path";
import { Context, Effect, Layer, Schema } from "effect";
import {
    account,
    apikey,
    invitation,
    jwks,
    member,
    oauthAccessToken,
    oauthClient,
    oauthClientAssertion,
    oauthClientResource,
    oauthConsent,
    oauthRefreshToken,
    oauthResource,
    organization,
    passkey,
    session,
    user,
    verification,
} from "./auth-schema";
import { ApiError, createReadApi } from "./api";
import { authSecret as developmentSecret, createAuth } from "./auth";
import { createChecks } from "./check";
import {
    defaultTxt,
    hasToken,
    newDomainToken,
    normalizeDomain,
    txtName,
    type TxtLookup,
} from "./domains";
import { uptimeEvents } from "./events";
import { badgeContent, badgeSvg, type BadgeKind } from "./badges";
import { backupSchedule, backupsOn } from "./backup";
import { MAX_PATTERN } from "./regex";
import {
    LOGO_PATTERN,
    MAX_CSS_BYTES,
    MAX_FOOTER,
    PASSWORD_COST,
    rssFeed,
    safeCss,
    unlockToken,
    unlocked,
} from "./pages";
import { createListeners } from "./listeners";
import { MIN_INTERVAL_SEC, parseStatusCodes, pickOrg, redactUrl } from "./logic";
import { MAX_DURATION_MIN, windowProblem } from "./maintenance";
import { SETTINGS_ID, createMailer, encryptSecret } from "./mail";
import {
    addressesOf,
    maskConfig,
    normalizeConfig,
    type ChannelConfig,
    type ChannelKind,
} from "./channels";
import {
    Mailer,
    MailerConsole,
    Notifier,
    newSigningSecret,
    notifierLayer,
    testNotice,
} from "./notify";
import { Probe, probeLayer } from "./probe";
import { createApiRoutes } from "./routes";
import { Detail, Overview, PublicPage, createQueries } from "./queries";
import {
    CHANNEL_KINDS,
    DNS_TYPES,
    HTTP_METHODS,
    JSON_OPS,
    MAINTENANCE_KINDS,
    MONITOR_TYPES,
    PAGE_THEMES,
    SEVERITIES,
    channels,
    checks,
    dailyStats,
    incidents,
    instanceSettings,
    maintenance,
    monitors,
    notificationLog,
    outbox,
    schedules,
    statusPages,
    statusPosts,
} from "./schema";
import { defaultNet, refuseTarget, type Net } from "./ssrf";
import { isIP } from "node:net";
import {
    ImportError,
    MAX_DB_BYTES,
    MAX_TEXT_BYTES,
    SOURCES,
    createImporter,
    type ImportSource,
} from "./import";
import { registerTools } from "./tools";

export interface MonitorAppOptions {
    /** The Postgres database. Default: `DATABASE_URL`. */
    databaseUrl?: string;
    /** Most connections the app opens. Default 10. */
    maxConnections?: number;
    /** Unique per app in one process. */
    serviceName?: string;
    /** Tests pass `{ timer: false }` so deliveries and schedules run only when drained. */
    dispatch?: DispatchOptions;
    /** Signs sessions (32 or more characters). Default: `AUTH_SECRET`, or one made once in development. */
    authSecret?: string;
    /** Where the page is served. Default: `BASE_URL`, or `http://localhost:5179`. */
    baseURL?: string;
    /** How names resolve and which addresses may be connected to. Default: the real network, refusing private and reserved addresses unless `UPTIME_ALLOW_PRIVATE_TARGETS=1`. */
    net?: Net;
    /** TXT lookups that verify custom domains. Default: the system resolver. */
    txt?: TxtLookup;
    /** Where probes go out. Tests pass a fake. */
    probe?: Layer.Layer<Probe>;
    /** How notifications are sent. Tests pass a fake. */
    notifier?: Layer.Layer<Notifier>;
    /** How email leaves, when `notifier` is the real one. Default: SMTP from the instance settings or `SMTP_URL`, else the console. */
    mailer?: Layer.Layer<Mailer>;
    /** `cloud` (open sign-up, a team per account) or `self-hosted` (sign-up by invitation). Default: `UPTIME_EDITION`, else `cloud`. */
    edition?: Edition;
    /** A folder of the built page to serve, with `index.html` for every other path. Default: `UPTIME_STATIC_DIR`, else none. */
    staticDir?: string;
}

export const EDITIONS = ["cloud", "self-hosted"] as const;
export type Edition = (typeof EDITIONS)[number];

const editionFromEnv = (): Edition => {
    const value = process.env.UPTIME_EDITION ?? "cloud";
    if (!(EDITIONS as readonly string[]).includes(value))
        throw new Error(`UPTIME_EDITION must be ${EDITIONS.join(" or ")}, not "${value}"`);
    return value as Edition;
};

const FROM = /^([^<>\r\n]*<)?[^\s<>@,;]+@[^\s<>@,;]+>?$/;

const oneOf = (values: readonly string[]) => Schema.Literals(values);

const SLUG = "^[a-z0-9][a-z0-9-]{0,62}$";
const HOST = /^[A-Za-z0-9.:\-[\]]{1,253}$/;
const Ids = Schema.Array(Schema.String).check(Schema.isMaxLength(100));

/** The signed-in account and the organization it works in, as the `Signed` middleware resolves them. */
export type Caller = {
    user: { id: string; write?: boolean };
    org: { id: string; role: string };
};
/** The caller of every action that is not `public`: read it with `yield* Actor`. */
export class Actor extends Context.Service<Actor, Caller>()("uptime/Actor") {}

/** The caller the `/mcp` route authenticated, by the request it hands Brick's MCP handler, which runs the middleware on that request. */
export const mcpCallers = new WeakMap<Request, Caller>();

/**
 * Refusals as 0.16's `error.CODE(message)`: they throw, so they also work in plain helpers and
 * statements. A thrown `BrickError` answers with its status and code. In a generator prefer
 * `return yield* new NotFound({ message })`.
 */
const refuse =
    (code: string, status: number) =>
    (message: string): never => {
        throw new BrickError({ code, status, message });
    };
export const error = {
    BAD_REQUEST: refuse("BAD_REQUEST", 400),
    FORBIDDEN: refuse("FORBIDDEN", 403),
    NOT_FOUND: refuse("NOT_FOUND", 404),
    CONFLICT: refuse("CONFLICT", 409),
};

/** Files of the built page, and its `index.html` for every other path. Built assets are named by their content, so they never change. */
function staticHandler(dir: string, noindex: (request: Request) => Promise<boolean>) {
    const root = normalize(join(dir, sep));
    return async (request: Request) => {
        const path = decodeURIComponent(new URL(request.url).pathname);
        if (path.startsWith("/api/")) return new Response("Not found", { status: 404 });
        const wanted = normalize(join(root, path));
        const file = Bun.file(wanted);
        if (wanted.startsWith(root) && path !== "/" && (await file.exists()))
            return new Response(file, {
                headers: path.startsWith("/assets/")
                    ? { "cache-control": "public, max-age=31536000, immutable" }
                    : {},
            });
        // A page that asks not to be listed says so in the header and in the document, for crawlers that read either.
        if (await noindex(request))
            return new Response(
                (await Bun.file(join(root, "index.html")).text()).replace(
                    "</head>",
                    '<meta name="robots" content="noindex" /></head>',
                ),
                {
                    headers: {
                        "content-type": "text/html; charset=utf-8",
                        "cache-control": "no-cache",
                        "x-robots-tag": "noindex",
                    },
                },
            );
        return new Response(Bun.file(join(root, "index.html")), {
            headers: { "cache-control": "no-cache" },
        });
    };
}

export function createMonitorApp(options: MonitorAppOptions) {
    const edition = options.edition ?? editionFromEnv();
    const net = options.net ?? defaultNet();
    const secret = options.authSecret ?? developmentSecret();
    // Brick runs an Effect as it is, so every service it needs is provided here,
    // once. An Effect that still needs one is a type error where it is returned.
    // The counters of rate limits and the figures of badges. Redis when REDIS_URL is set, so every process shares them; memory otherwise.
    const cache = defineStorage({
        driver: process.env.REDIS_URL ? redis() : memory(),
    });
    const databaseUrl =
        options.databaseUrl ?? process.env.DATABASE_URL ?? "postgresql://localhost:5432/uptime_kit";
    const database = defineDatabase({
        name: "uptime",
        postgres: databaseUrl,
        max: options.maxConnections ?? 10,
        tables: {
            user,
            session,
            account,
            verification,
            passkey,
            organization,
            member,
            invitation,
            apikey,
            jwks,
            oauthClient,
            oauthResource,
            oauthClientResource,
            oauthRefreshToken,
            oauthAccessToken,
            oauthConsent,
            oauthClientAssertion,
            monitors,
            checks,
            dailyStats,
            incidents,
            channels,
            notificationLog,
            statusPages,
            statusPosts,
            maintenance,
            instanceSettings,
            outbox,
            schedules,
        },
    });
    // Tables come from the migrations in `drizzle/` (`bun run db:migrate`), not from the app.
    // Brick's own `ctx.db` (and a CRUD hook's `tx`) runs queries as Effects. The app's code and Better Auth
    // await their queries, so they share a promise-based Drizzle client on a pool of their own.
    const client = postgres(databaseUrl, { max: options.maxConnections ?? 10 });
    const db: any = drizzle({ client });

    // Mail is resolved on every send: settings row, then SMTP_URL, then the console.
    const smtp = options.mailer
        ? undefined
        : createMailer({ db, secret, net, selfHosted: edition === "self-hosted" });
    const mailer = options.mailer ?? smtp?.layer ?? MailerConsole;
    // Brick runs an Effect as it is, so every service it needs is provided here,
    // once. An Effect that still needs one is a type error where it is returned.
    const layer = Layer.mergeAll(
        options.probe ?? probeLayer(net),
        options.notifier ?? notifierLayer(net).pipe(Layer.provide(mailer)),
    );
    const run = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provide(effect, layer);

    // Rejects with the mailer's own reason, not Effect's wrapper around it.
    const sendMail = (mail: { to: string; subject: string; text: string }) =>
        Effect.runPromise(
            Effect.gen(function* () {
                const m = yield* Mailer;
                yield* m.send(mail);
            }).pipe(
                Effect.provide(mailer),
                Effect.mapError((e) => new Error(e.reason)),
            ),
        );

    const railway = process.env.RAILWAY_PUBLIC_DOMAIN;
    const baseURL =
        options.baseURL ??
        (process.env.BASE_URL ||
            // The address Railway and Render give the service, so a one-click deploy needs no BASE_URL.
            (railway && `https://${railway}`) ||
            process.env.RENDER_EXTERNAL_URL ||
            "http://localhost:5179");
    const appHost = new URL(baseURL).hostname.toLowerCase();
    const txt = options.txt ?? defaultTxt;
    const auth = createAuth({
        db,
        secret,
        baseURL,
        selfHosted: edition === "self-hosted",
        // Password reset and invitation links go out through the same Mailer as email alerts.
        sendMail,
    });

    // Who is calling: the account in the session cookie and the organization it works in. A call without a session
    // is refused (401) before anything runs, and a session with no organization too (403); `public` actions skip this.
    const Signed = defineMiddleware({
        provides: Actor,
        resolve: function* ({ request }) {
            // The MCP tools run for the account or key the `/mcp` route authenticated.
            const named = mcpCallers.get(request);
            if (named) return named;
            const found = yield* Effect.promise(() =>
                auth.api.getSession({ headers: request.headers }).catch(() => null),
            );
            if (!found) return yield* new Unauthorized({ message: "Sign in first" });
            // Membership is read on every call, so a removed member loses access at once; the session's choice is used only while it is still theirs.
            const memberships = yield* Effect.promise(
                (): Promise<{ orgId: string; role: string }[]> =>
                    db
                        .select({ orgId: member.organizationId, role: member.role })
                        .from(member)
                        .where(eq(member.userId, found.user.id))
                        .orderBy(asc(member.createdAt)),
            );
            const current = pickOrg(memberships, found.session.activeOrganizationId);
            if (!current) return yield* new Forbidden({ message: "Join or create a team first" });
            return { user: { id: found.user.id }, org: { id: current.orgId, role: current.role } };
        },
        identity: (caller) => ({ id: caller.user.id }),
    });

    const service = defineService(options.serviceName ?? "uptime", {
        database,
        events: uptimeEvents,
        // The counters of rate limits.
        storage: cache,
        middleware: [Signed],
    });

    /**
     * Rows are the organization's alone: a row of another is missing (404) to every read, update and delete.
     * Every role (owner, admin, member) may read and write them; managing members is Better Auth's, which checks the role itself.
     * The middleware already refused a caller without an organization.
     */
    const inOrg = (table: { orgId: any }) => ({
        guard: () => Effect.void,
        scope: function* ({ operation }: { operation: string }) {
            return operation === "create" ? undefined : eq(table.orgId, (yield* Actor).org.id);
        },
    });

    const checking = createChecks({ db, events: service.events });
    const queries = createQueries(db);

    // Checks that the ids a write names are the organization's own. An id of another's is refused as unknown, so it is neither attached nor shown.
    // `tx` is a CRUD hook's transaction, whose queries are Effects.
    const ownIds = (
        tx: any,
        table: typeof monitors | typeof channels,
        ids: unknown,
        orgId: string,
    ) =>
        Effect.gen(function* () {
            const list = [...new Set((ids ?? []) as string[])];
            if (list.length === 0) return true;
            const rows: unknown[] = yield* tx
                .select({ id: table.id })
                .from(table)
                .where(and(inArray(table.id, list), eq(table.orgId, orgId)));
            return rows.length === list.length;
        });

    // MONITORS

    type Shape = {
        type: string;
        url: string;
        host: string;
        port: number;
        acceptedStatus?: string;
        dnsServer?: string;
        jsonOp?: string;
        jsonExpected?: string;
    };
    /** What a monitor of each type needs to point at, and that it points somewhere public. */
    const monitorProblem = async (m: Shape): Promise<string | null> => {
        if (m.type === "push") return null;
        if (m.type === "tcp")
            return HOST.test(m.host.trim()) && m.port >= 1 && m.port <= 65535
                ? refuseTarget(net, m.host.trim())
                : "A TCP monitor needs a host and a port from 1 to 65535";
        if (m.type === "ping")
            return HOST.test(m.host.trim())
                ? refuseTarget(net, m.host.trim())
                : "A ping monitor needs a host";
        if (m.type === "dns") {
            if (!HOST.test(m.host.trim())) return "A DNS monitor needs a name to resolve";
            const server = (m.dnsServer ?? "").trim();
            // The resolver is connected to, so it must be a public address like any other target.
            return server !== "" && (!isIP(server) || !net.allowed(server))
                ? "The resolver must be a public IP address"
                : null;
        }
        let host = "";
        try {
            host = new URL(m.url).hostname;
        } catch {
            // refuseTarget names the problem.
        }
        if (m.type === "http") {
            if (m.acceptedStatus !== undefined && !parseStatusCodes(m.acceptedStatus))
                return "Accepted status codes look like 200-299,301";
            if (m.jsonOp === "regex")
                try {
                    new RegExp(m.jsonExpected ?? "");
                    if ((m.jsonExpected ?? "").length > MAX_PATTERN)
                        return `The regular expression is longer than ${MAX_PATTERN} characters`;
                } catch {
                    return "The expected value is not a valid regular expression";
                }
        }
        return refuseTarget(
            net,
            host,
            m.url,
            m.type === "cert"
                ? ["https:"]
                : m.type === "websocket"
                  ? ["ws:", "wss:"]
                  : ["http:", "https:"],
        );
    };

    crud(service, {
        name: "monitor",
        table: monitors,
        id: monitors.id,
        access: inOrg(monitors),
        fields: {
            id: { read: true, filter: ["eq"] },
            name: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
            },
            type: { read: true, create: true, schema: oneOf(MONITOR_TYPES) },
            url: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMaxLength(2048)),
                // Credentials, the query string and the fragment never leave the server.
                scrub: ({ value }) => Effect.sync(() => redactUrl(String(value))),
            },
            host: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMaxLength(253)),
            },
            port: {
                read: true,
                create: true,
                update: true,
                schema: Schema.Int.check(
                    Schema.isGreaterThanOrEqualTo(0),
                    Schema.isLessThanOrEqualTo(65535),
                ),
            },
            intervalSec: {
                read: true,
                create: true,
                update: true,
                schema: Schema.Int.check(
                    Schema.isGreaterThanOrEqualTo(20),
                    Schema.isLessThanOrEqualTo(86_400),
                ),
            },
            retries: {
                read: true,
                create: true,
                update: true,
                schema: Schema.Int.check(
                    Schema.isGreaterThanOrEqualTo(0),
                    Schema.isLessThanOrEqualTo(10),
                ),
            },
            timeoutMs: {
                read: true,
                create: true,
                update: true,
                schema: Schema.Int.check(
                    Schema.isGreaterThanOrEqualTo(1000),
                    Schema.isLessThanOrEqualTo(60_000),
                ),
            },
            paused: { read: true, create: true, update: true },
            acceptedStatus: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMinLength(3), Schema.isMaxLength(100)),
            },
            method: { read: true, create: true, update: true, schema: oneOf(HTTP_METHODS) },
            headers: {
                read: true,
                create: true,
                update: true,
                schema: Schema.Array(
                    Schema.Struct({
                        name: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{1,100}$/)),
                        value: Schema.String.check(Schema.isMaxLength(2000)),
                    }),
                ).check(Schema.isMaxLength(20)),
                // Values are secrets (tokens): only the names leave the server. Saving a name with an empty value keeps the stored one.
                scrub: ({ value }) =>
                    Effect.sync(() =>
                        ((value ?? []) as { name: string }[]).map((h) => ({
                            name: h.name,
                            value: "",
                        })),
                    ),
            },
            body: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMaxLength(10_000)),
            },
            ignoreTls: { read: true, create: true, update: true },
            followRedirects: { read: true, create: true, update: true },
            invert: { read: true, create: true, update: true },
            maxResponseMs: {
                read: true,
                create: true,
                update: true,
                schema: Schema.Int.check(
                    Schema.isGreaterThanOrEqualTo(0),
                    Schema.isLessThanOrEqualTo(60_000),
                ),
            },
            jsonPath: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMaxLength(200)),
            },
            jsonOp: { read: true, create: true, update: true, schema: oneOf(JSON_OPS) },
            jsonExpected: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMaxLength(500)),
            },
            dnsType: { read: true, create: true, update: true, schema: oneOf(DNS_TYPES) },
            dnsServer: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMaxLength(45)),
            },
            pushToken: { read: true },
            // Set through setMonitorBadges.
            badgeToken: { read: true },
            retryIntervalSec: {
                read: true,
                create: true,
                update: true,
                schema: Schema.Int.check(
                    Schema.isGreaterThanOrEqualTo(0),
                    Schema.isLessThanOrEqualTo(86_400),
                ),
            },
            resendMinutes: {
                read: true,
                create: true,
                update: true,
                schema: Schema.Int.check(
                    Schema.isGreaterThanOrEqualTo(0),
                    Schema.isLessThanOrEqualTo(10_080),
                ),
            },
            description: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMaxLength(500)),
            },
            tags: {
                read: true,
                create: true,
                update: true,
                schema: Schema.Array(
                    Schema.Struct({
                        name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(30)),
                        color: Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/)),
                    }),
                ).check(Schema.isMaxLength(10)),
            },
            group: {
                read: true,
                create: true,
                update: true,
                filter: ["eq"],
                schema: Schema.String.check(Schema.isMaxLength(60)),
            },
            keyword: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMaxLength(200)),
            },
            keywordMode: {
                read: true,
                create: true,
                update: true,
                schema: oneOf(["include", "exclude"]),
            },
            certWarnDays: {
                read: true,
                create: true,
                update: true,
                schema: Schema.Int.check(
                    Schema.isGreaterThanOrEqualTo(1),
                    Schema.isLessThanOrEqualTo(365),
                ),
            },
            channelIds: { read: true, create: true, update: true, schema: Ids },
            // Written by checks only.
            state: { read: true },
            failures: { read: true },
            lastCheckedAt: { read: true },
            createdAt: { read: true, sort: true },
        },
        hooks: {
            beforeCreate: function* ({ data, tx }) {
                const org = (yield* Actor).org.id;
                data.orgId = org;
                if (data.type === "push")
                    data.pushToken = Buffer.from(
                        crypto.getRandomValues(new Uint8Array(24)),
                    ).toString("base64url");
                const merged = {
                    type: "http",
                    url: "",
                    host: "",
                    port: 0,
                    ...data,
                } as Shape & { intervalSec?: unknown };
                const problem = yield* Effect.promise(() => monitorProblem(merged));
                if (problem) error.BAD_REQUEST(problem);
                if (
                    merged.intervalSec !== undefined &&
                    Number(merged.intervalSec) < MIN_INTERVAL_SEC
                )
                    error.BAD_REQUEST(`Checks run at most every ${MIN_INTERVAL_SEC} seconds`);
                if (!(yield* ownIds(tx, channels, data.channelIds, org)))
                    error.BAD_REQUEST("Unknown notification channel");
            },
            beforeUpdate: function* ({ id, data, tx }) {
                const org = (yield* Actor).org.id;
                const [row]: (typeof monitors.$inferSelect)[] = yield* tx
                    .select()
                    .from(monitors)
                    .where(and(eq(monitors.id, String(id)), eq(monitors.orgId, org)));
                if (!row) return;
                // A header saved with an empty value keeps the value it had.
                if (data.headers !== undefined)
                    data.headers = (data.headers as { name: string; value: string }[]).map((h) => ({
                        name: h.name,
                        value:
                            h.value !== ""
                                ? h.value
                                : (row.headers.find(
                                      (old) => old.name.toLowerCase() === h.name.toLowerCase(),
                                  )?.value ?? ""),
                    }));
                const problem = yield* Effect.promise(() =>
                    monitorProblem({ ...row, ...data } as Shape),
                );
                if (problem) error.BAD_REQUEST(problem);
                if (data.intervalSec !== undefined && Number(data.intervalSec) < MIN_INTERVAL_SEC)
                    error.BAD_REQUEST(`Checks run at most every ${MIN_INTERVAL_SEC} seconds`);
                if (
                    data.channelIds !== undefined &&
                    !(yield* ownIds(tx, channels, data.channelIds, org))
                )
                    error.BAD_REQUEST("Unknown notification channel");
            },
            afterDelete: function* ({ id, tx }) {
                const key = String(id);
                yield* tx.delete(checks).where(eq(checks.monitorId, key));
                yield* tx.delete(dailyStats).where(eq(dailyStats.monitorId, key));
                yield* tx.delete(incidents).where(eq(incidents.monitorId, key));
            },
        },
    });

    crud(service, {
        name: "incident",
        table: incidents,
        id: incidents.id,
        access: inOrg(incidents),
        operations: { create: false, update: false, delete: false },
        fields: {
            id: { read: true },
            monitorId: { read: true, filter: ["eq"] },
            startedAt: { read: true, sort: true },
            resolvedAt: { read: true },
            durationMs: { read: true },
            reason: { read: true },
        },
    });

    // NOTIFICATION CHANNELS

    /** Cleans a channel's settings for its kind and refuses any address the server may not call. */
    const channelConfig = async (
        kind: ChannelKind,
        input: unknown,
        keep: ChannelConfig = {},
    ): Promise<{ config: ChannelConfig; problem: null } | { config: null; problem: string }> => {
        const made = normalizeConfig(kind, (input ?? {}) as Record<string, unknown>, keep);
        if (made.problem !== null) return made;
        for (const address of addressesOf(kind, made.config)) {
            let host = "";
            try {
                host = new URL(address).hostname;
            } catch {
                // refuseTarget names the problem.
            }
            const problem = await refuseTarget(net, host, address, ["https:", "http:"]);
            if (problem) return { config: null, problem };
        }
        return made;
    };

    crud(service, {
        name: "channel",
        table: channels,
        id: channels.id,
        access: inOrg(channels),
        fields: {
            id: { read: true, filter: ["eq"] },
            name: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
            },
            kind: { read: true, create: true, schema: oneOf(CHANNEL_KINDS) },
            config: {
                read: true,
                create: true,
                update: true,
                schema: Schema.Record(Schema.String, Schema.String).check(
                    Schema.isMaxProperties(20),
                ),
                // Keys, tokens and webhook URLs are secrets: show where they point or their last characters, never the value.
                scrub: ({ value }) => Effect.sync(() => maskConfig((value ?? {}) as ChannelConfig)),
            },
            sendOnRecovery: { read: true, create: true, update: true },
        },
        hooks: {
            beforeCreate: function* ({ data }) {
                data.orgId = (yield* Actor).org.id;
                const made = yield* Effect.promise(() =>
                    channelConfig(data.kind as ChannelKind, data.config),
                );
                if (made.problem !== null) error.BAD_REQUEST(made.problem);
                else data.config = made.config;
            },
            beforeUpdate: function* ({ id, data, tx }) {
                if (data.config === undefined) return;
                const org = (yield* Actor).org.id;
                const [row]: (typeof channels.$inferSelect)[] = yield* tx
                    .select()
                    .from(channels)
                    .where(and(eq(channels.id, String(id)), eq(channels.orgId, org)));
                if (!row) return;
                // A value left empty keeps what was saved: the page never has the secrets to send back.
                const made = yield* Effect.promise(() =>
                    channelConfig(row.kind, data.config, row.config),
                );
                if (made.problem !== null) error.BAD_REQUEST(made.problem);
                else data.config = made.config;
            },
        },
    });

    // STATUS PAGES, THEIR POSTS AND MAINTENANCE

    const monitorIdsOf = (groups: unknown) => [
        ...new Set(((groups ?? []) as { monitorIds: string[] }[]).flatMap((g) => g.monitorIds)),
    ];

    /** The page's CSS, within its size and with what loads other sites taken out. */
    const cleanCss = (data: Record<string, unknown>) => {
        if (typeof data.customCss !== "string") return;
        if (Buffer.byteLength(data.customCss) > MAX_CSS_BYTES)
            error.BAD_REQUEST(`Custom CSS can be ${MAX_CSS_BYTES / 1024} KB at most`);
        data.customCss = safeCss(data.customCss);
    };

    crud(service, {
        name: "statusPage",
        table: statusPages,
        id: statusPages.id,
        access: inOrg(statusPages),
        fields: {
            id: { read: true, filter: ["eq"] },
            slug: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isPattern(new RegExp(SLUG))),
            },
            title: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
            },
            description: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMaxLength(1000)),
            },
            groups: {
                read: true,
                create: true,
                update: true,
                schema: Schema.Array(
                    Schema.Struct({
                        name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
                        monitorIds: Ids,
                    }),
                ).check(Schema.isMaxLength(50)),
            },
            logoUrl: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(
                    Schema.isPattern(new RegExp(LOGO_PATTERN)),
                    Schema.isMaxLength(2000),
                ),
            },
            footer: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMaxLength(MAX_FOOTER)),
            },
            customCss: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMaxLength(MAX_CSS_BYTES)),
            },
            theme: { read: true, create: true, update: true, schema: oneOf(PAGE_THEMES) },
            showCertExpiry: { read: true, create: true, update: true },
            noindex: { read: true, create: true, update: true },
            // Whether a password is set. The password itself is set through setPagePassword, and its hash is never read.
            locked: { read: true },
            // Set through setPageDomain and verifyPageDomain, which check the name and the DNS.
            domain: { read: true },
            domainToken: { read: true },
            domainVerifiedAt: { read: true },
        },
        hooks: {
            beforeCreate: function* ({ data, tx }) {
                const org = (yield* Actor).org.id;
                data.orgId = org;
                const taken: unknown[] = yield* tx
                    .select({ id: statusPages.id })
                    .from(statusPages)
                    .where(eq(statusPages.slug, String(data.slug)));
                if (taken.length) error.CONFLICT("That address is taken");
                // A page may only show monitors its organization has.
                if (!(yield* ownIds(tx, monitors, monitorIdsOf(data.groups), org)))
                    error.BAD_REQUEST("Unknown monitor");
                cleanCss(data);
            },
            beforeUpdate: function* ({ id, data, tx }) {
                const org = (yield* Actor).org.id;
                cleanCss(data);
                if (data.slug !== undefined) {
                    const taken = (yield* tx
                        .select({ id: statusPages.id })
                        .from(statusPages)
                        .where(eq(statusPages.slug, String(data.slug)))) as { id: string }[];
                    if (taken.some((row) => row.id !== String(id)))
                        error.CONFLICT("That address is taken");
                }
                if (
                    data.groups !== undefined &&
                    !(yield* ownIds(tx, monitors, monitorIdsOf(data.groups), org))
                )
                    error.BAD_REQUEST("Unknown monitor");
            },
            afterDelete: function* ({ id, tx }) {
                yield* tx.delete(statusPosts).where(eq(statusPosts.pageId, String(id)));
            },
        },
    });

    crud(service, {
        name: "statusPost",
        table: statusPosts,
        id: statusPosts.id,
        access: inOrg(statusPosts),
        fields: {
            id: { read: true },
            pageId: { read: true, create: true, filter: ["eq"] },
            title: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
            },
            body: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMaxLength(5000)),
            },
            severity: {
                read: true,
                create: true,
                update: true,
                schema: oneOf(SEVERITIES),
            },
            resolved: { read: true, create: true, update: true },
            createdAt: { read: true, sort: true },
        },
        hooks: {
            beforeCreate: function* ({ data, tx }) {
                const org = (yield* Actor).org.id;
                data.orgId = org;
                const page: unknown[] = yield* tx
                    .select({ id: statusPages.id })
                    .from(statusPages)
                    .where(
                        and(eq(statusPages.id, String(data.pageId)), eq(statusPages.orgId, org)),
                    );
                // A post goes on a page of its author's, or nowhere.
                if (page.length === 0) error.NOT_FOUND("No such status page");
            },
        },
    });

    const MaybeDate = Schema.NullOr(Schema.String.check(Schema.isMaxLength(10)));
    const blankToNull = (data: Record<string, unknown>) => {
        for (const k of ["activeFrom", "activeUntil"]) if (data[k] === "") data[k] = null;
    };
    crud(service, {
        name: "maintenance",
        table: maintenance,
        id: maintenance.id,
        access: inOrg(maintenance),
        fields: {
            id: { read: true },
            title: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
            },
            kind: { read: true, create: true, update: true, schema: oneOf(MAINTENANCE_KINDS) },
            startsAt: {
                read: true,
                create: true,
                update: true,
                sort: true,
                schema: Schema.Int,
            },
            endsAt: { read: true, create: true, update: true, schema: Schema.Int },
            startTime: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMaxLength(5)),
            },
            durationMin: {
                read: true,
                create: true,
                update: true,
                schema: Schema.Int.check(
                    Schema.isGreaterThanOrEqualTo(1),
                    Schema.isLessThanOrEqualTo(MAX_DURATION_MIN),
                ),
            },
            timezone: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMaxLength(64)),
            },
            weekdays: {
                read: true,
                create: true,
                update: true,
                schema: Schema.Array(
                    Schema.Int.check(
                        Schema.isGreaterThanOrEqualTo(0),
                        Schema.isLessThanOrEqualTo(6),
                    ),
                ).check(Schema.isMaxLength(7)),
            },
            monthDays: {
                read: true,
                create: true,
                update: true,
                schema: Schema.Array(
                    Schema.Int.check(
                        Schema.isGreaterThanOrEqualTo(1),
                        Schema.isLessThanOrEqualTo(31),
                    ),
                ).check(Schema.isMaxLength(31)),
            },
            activeFrom: { read: true, create: true, update: true, schema: MaybeDate },
            activeUntil: { read: true, create: true, update: true, schema: MaybeDate },
            active: { read: true, create: true, update: true },
            activatedAt: { read: true },
            monitorIds: { read: true, create: true, update: true, schema: Ids },
        },
        hooks: {
            beforeCreate: function* ({ data, tx }) {
                const org = (yield* Actor).org.id;
                data.orgId = org;
                blankToNull(data);
                data.activatedAt = Date.now();
                const problem = windowProblem(data as never);
                if (problem) error.BAD_REQUEST(problem);
                if (!(yield* ownIds(tx, monitors, data.monitorIds, org)))
                    error.BAD_REQUEST("Unknown monitor");
            },
            beforeUpdate: function* ({ id, data, tx }) {
                const org = (yield* Actor).org.id;
                const [row]: (typeof maintenance.$inferSelect)[] = yield* tx
                    .select()
                    .from(maintenance)
                    .where(and(eq(maintenance.id, String(id)), eq(maintenance.orgId, org)));
                blankToNull(data);
                if (row) {
                    const problem = windowProblem({ ...row, ...data });
                    if (problem) error.BAD_REQUEST(problem);
                    // A manual window began when it was switched on.
                    if (
                        (data.active === true && !row.active) ||
                        (data.kind === "manual" && row.kind !== "manual")
                    )
                        data.activatedAt = Date.now();
                }
                if (
                    data.monitorIds !== undefined &&
                    !(yield* ownIds(tx, monitors, data.monitorIds, org))
                )
                    error.BAD_REQUEST("Unknown monitor");
            },
        },
    });

    // ACTIONS

    service.action({
        name: "workspace",
        description:
            "The organization the caller works in, their role in it, and the others they belong to",
        method: "GET",
        output: Schema.Struct({
            userId: Schema.String,
            org: Schema.Struct({ id: Schema.String, name: Schema.String }),
            role: Schema.String,
            orgs: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
        }),
        execute: function* () {
            const { user: me, org } = yield* Actor;
            const orgs = yield* Effect.promise((): Promise<{ id: string; name: string }[]> =>
                db
                    .select({ id: organization.id, name: organization.name })
                    .from(member)
                    .innerJoin(organization, eq(organization.id, member.organizationId))
                    .where(eq(member.userId, me.id))
                    .orderBy(asc(member.createdAt)),
            );
            return { userId: me.id, org: orgs.find((o) => o.id === org.id)!, role: org.role, orgs };
        },
    });

    service.action({
        name: "overview",
        description: "Every monitor with its state, heartbeats, uptime and latency",
        method: "GET",
        output: Overview,
        execute: function* () {
            return yield* queries.overview((yield* Actor).org.id);
        },
    });

    service.action({
        name: "monitorDetail",
        description: "A monitor's 24 hour chart, daily uptime and latest incidents",
        method: "GET",
        input: Schema.Struct({ id: Schema.String }),
        output: Detail,
        execute: function* ({ input }) {
            const found = yield* queries.detail((yield* Actor).org.id, input.id);
            if (!found) return yield* new NotFound({ message: "No such monitor" });
            return found;
        },
    });

    service.action({
        name: "check",
        description: "Probe a monitor now and record the result",
        input: Schema.Struct({ id: Schema.String }),
        output: Schema.Struct({
            ok: Schema.Boolean,
            status: Schema.NullOr(Schema.Number),
            latencyMs: Schema.Number,
            error: Schema.NullOr(Schema.String),
        }),
        // A check connects out, so a caller may only ask for so many.
        rateLimit: { per: "actor", max: 30, windowMs: 60_000 },
        execute: ({ input }) =>
            run(
                Effect.gen(function* () {
                    const org = (yield* Actor).org.id;
                    const [found] = yield* Effect.promise(
                        (): Promise<(typeof monitors.$inferSelect)[]> =>
                            db
                                .select()
                                .from(monitors)
                                .where(and(eq(monitors.id, input.id), eq(monitors.orgId, org))),
                    );
                    if (!found) return yield* new NotFound({ message: "No such monitor" });
                    if (found.type === "push")
                        return yield* new BadRequest({
                            message: "A push monitor is checked when it is pushed to",
                        });
                    // A database failure inside the check is a 500, logged.
                    const outcome = yield* checking.checkMonitor(found).pipe(Effect.orDie);
                    return {
                        ok: outcome.ok,
                        status: outcome.status,
                        latencyMs: outcome.latencyMs,
                        error: outcome.error,
                    };
                }),
            ),
    });

    service.action({
        name: "testChannel",
        description: "Send a test notification through a channel",
        input: Schema.Struct({ id: Schema.String }),
        output: Schema.Struct({ ok: Schema.Boolean, error: Schema.NullOr(Schema.String) }),
        rateLimit: { per: "actor", max: 5, windowMs: 60_000 },
        execute: ({ input }) =>
            run(
                Effect.gen(function* () {
                    const org = (yield* Actor).org.id;
                    const [channel] = yield* Effect.promise(
                        (): Promise<(typeof channels.$inferSelect)[]> =>
                            db
                                .select()
                                .from(channels)
                                .where(and(eq(channels.id, input.id), eq(channels.orgId, org))),
                    );
                    if (!channel) return yield* new NotFound({ message: "No such channel" });
                    const notifier = yield* Notifier;
                    return yield* notifier.send(channel, testNotice(Date.now())).pipe(
                        Effect.as({ ok: true, error: null as string | null }),
                        Effect.catchTag("NotifyFailed", (e) =>
                            Effect.succeed({ ok: false, error: e.reason as string | null }),
                        ),
                    );
                }),
            ),
    });

    service.action({
        name: "rotateChannelSecret",
        description:
            "Make a new signing secret for a webhook channel. Its requests carry a standard-webhooks signature made with it. The secret is in the answer once and never again.",
        input: Schema.Struct({ id: Schema.String }),
        output: Schema.Struct({ secret: Schema.String }),
        rateLimit: { per: "actor", max: 10, windowMs: 60_000 },
        execute: function* ({ input }) {
            const org = (yield* Actor).org.id;
            const [channel] = yield* Effect.promise((): Promise<(typeof channels.$inferSelect)[]> =>
                db
                    .select()
                    .from(channels)
                    .where(and(eq(channels.id, input.id), eq(channels.orgId, org))),
            );
            if (!channel) return yield* new NotFound({ message: "No such channel" });
            if (channel.kind !== "webhook")
                return yield* new BadRequest({
                    message: "Only a webhook channel signs its requests",
                });
            const secret = newSigningSecret();
            yield* Effect.promise(() =>
                db
                    .update(channels)
                    .set({ config: { ...channel.config, secret } })
                    .where(eq(channels.id, channel.id)),
            );
            return { secret };
        },
    });

    // API KEYS

    service.action({
        name: "createApiKey",
        description:
            "Make an API key for the organization. Only the server can grant write access, so the page asks here, not Better Auth.",
        input: Schema.Struct({
            name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(60)),
            access: oneOf(["read", "write"]),
            expiresInDays: Schema.optional(
                Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(365)),
            ),
        }),
        output: Schema.Struct({
            id: Schema.String,
            name: Schema.String,
            key: Schema.String,
            start: Schema.NullOr(Schema.String),
        }),
        execute: function* ({ input }) {
            const { user: me, org } = yield* Actor;
            const made: any = yield* Effect.tryPromise({
                try: () =>
                    auth.api.createApiKey({
                        body: {
                            name: input.name,
                            organizationId: org.id,
                            userId: me.id,
                            ...(input.expiresInDays
                                ? { expiresIn: input.expiresInDays * 86_400 }
                                : {}),
                            permissions: {
                                monitors: input.access === "write" ? ["read", "write"] : ["read"],
                            },
                        },
                    }),
                catch: (cause) => cause,
            }).pipe(
                // Better Auth checks that the caller is an owner or admin of the organization.
                Effect.catch((cause: any) =>
                    Effect.fail<Forbidden | BadRequest>(
                        cause?.statusCode === 403 || cause?.status === "FORBIDDEN"
                            ? new Forbidden({
                                  message: "Only an owner or admin can make API keys",
                              })
                            : new BadRequest({
                                  message: String(cause?.message ?? "The key could not be made"),
                              }),
                    ),
                ),
            );
            return {
                id: String(made.id),
                name: String(made.name ?? input.name),
                key: String(made.key),
                start: (made.start ?? null) as string | null,
            };
        },
    });

    // INSTANCE

    service.action({
        name: "instance",
        description:
            "Which edition this server is, and whether anyone may sign up. Nothing secret.",
        method: "GET",
        public: true,
        input: Schema.Struct({
            host: Schema.optional(Schema.String.check(Schema.isMaxLength(253))),
        }),
        output: Schema.Struct({
            edition: oneOf(EDITIONS),
            signUpOpen: Schema.Boolean,
            /** Where the app lives, for links out of a status page served on a custom domain. */
            appUrl: Schema.String,
            /** The status page `host` serves, when it is a verified custom domain. */
            domainSlug: Schema.NullOr(Schema.String),
        }),
        execute: function* ({ input }) {
            const host = input.host?.toLowerCase().replace(/:\d+$/, "") ?? "";
            const domainSlug = host === "" || host === appHost ? null : yield* pageForDomain(host);
            return {
                edition,
                signUpOpen: edition === "cloud",
                appUrl: baseURL,
                domainSlug,
            };
        },
    });

    // CUSTOM DOMAINS: a status page served on a host name the organization owns.

    const pageForDomain = (domain: string) =>
        Effect.promise(async () => {
            const [row] = await db
                .select({ slug: statusPages.slug })
                .from(statusPages)
                .where(
                    and(eq(statusPages.domain, domain), isNotNull(statusPages.domainVerifiedAt)),
                );
            return (row?.slug as string | undefined) ?? null;
        });

    const ownPage = (id: string, org: string) =>
        Effect.promise(async () => {
            const [row] = await db
                .select()
                .from(statusPages)
                .where(and(eq(statusPages.id, id), eq(statusPages.orgId, org)));
            return row as typeof statusPages.$inferSelect | undefined;
        });

    service.action({
        name: "setPageDomain",
        description:
            "Give a status page a custom domain, or clear it with an empty one. It serves the page once verified.",
        input: Schema.Struct({
            id: Schema.String,
            domain: Schema.String.check(Schema.isMaxLength(253)),
        }),
        output: Schema.Struct({
            domain: Schema.NullOr(Schema.String),
            token: Schema.NullOr(Schema.String),
        }),
        execute: function* ({ input }) {
            const page = yield* ownPage(input.id, (yield* Actor).org.id);
            if (!page) return yield* new NotFound({ message: "No such status page" });
            if (input.domain.trim() === "") {
                yield* Effect.promise(() =>
                    db
                        .update(statusPages)
                        .set({ domain: null, domainToken: null, domainVerifiedAt: null })
                        .where(eq(statusPages.id, page.id)),
                );
                return { domain: null, token: null };
            }
            const domain = normalizeDomain(input.domain, appHost);
            if (!domain)
                return yield* new BadRequest({
                    message: "Enter a host name you own, such as status.example.com",
                });
            if ((yield* pageForDomain(domain)) !== null && page.domain !== domain)
                return yield* new Conflict({
                    message: "That domain already serves another status page",
                });
            // The same name keeps its token and verification; a new one starts over.
            if (page.domain === domain) return { domain, token: page.domainToken };
            const token = newDomainToken();
            yield* Effect.promise(() =>
                db
                    .update(statusPages)
                    .set({ domain, domainToken: token, domainVerifiedAt: null })
                    .where(eq(statusPages.id, page.id)),
            );
            return { domain, token };
        },
    });

    service.action({
        name: "verifyPageDomain",
        description:
            "Look up the domain's _uptime-kit TXT record and, when it holds the token, start serving the page there.",
        input: Schema.Struct({ id: Schema.String }),
        output: Schema.Struct({ verified: Schema.Boolean, error: Schema.NullOr(Schema.String) }),
        rateLimit: { per: "actor", max: 20, windowMs: 60_000 },
        execute: function* ({ input }) {
            const page = yield* ownPage(input.id, (yield* Actor).org.id);
            if (!page) return yield* new NotFound({ message: "No such status page" });
            if (!page.domain || !page.domainToken)
                return yield* new BadRequest({ message: "Set a domain first" });
            if (page.domainVerifiedAt) return { verified: true, error: null as string | null };
            const records = yield* Effect.tryPromise(() => txt(txtName(page.domain!))).pipe(
                Effect.catch(() => Effect.succeed(null)),
            );
            if (records === null)
                return {
                    verified: false,
                    error: "The DNS lookup failed. Try again in a minute.",
                };
            if (!hasToken(records, page.domainToken))
                return {
                    verified: false,
                    error: `No TXT record at ${txtName(page.domain)} holds the token yet. DNS can take a few minutes to update.`,
                };
            // shortcut: verified once and kept even if the TXT record goes, re-check on a schedule when that matters.
            const done = yield* Effect.tryPromise(() =>
                db
                    .update(statusPages)
                    .set({ domainVerifiedAt: Date.now() })
                    .where(eq(statusPages.id, page.id)),
            ).pipe(
                Effect.as(true),
                // The unique index: another page verified the same name first.
                Effect.catch(() => Effect.succeed(false)),
            );
            return done
                ? { verified: true, error: null }
                : { verified: false, error: "That domain already serves another status page" };
        },
    });

    // The mail server of a self-hosted install: for its owners and admins, and not found on a hosted service.
    const mailAdmin = Effect.gen(function* () {
        if (edition !== "self-hosted") return yield* new NotFound({ message: "Not found" });
        if (!(yield* Actor).org.role.split(",").some((r) => r === "owner" || r === "admin"))
            return yield* new Forbidden({
                message: "Only an owner or admin can change the mail server",
            });
    });
    const SmtpView = Schema.Struct({
        host: Schema.String,
        port: Schema.Int,
        secure: Schema.Boolean,
        user: Schema.String,
        hasPassword: Schema.Boolean,
        from: Schema.String,
        updatedAt: Schema.NullOr(Schema.Number),
    });
    const readSmtp = () =>
        Effect.promise(async (): Promise<typeof SmtpView.Type> => {
            const [row] = await db
                .select()
                .from(instanceSettings)
                .where(eq(instanceSettings.id, SETTINGS_ID));
            return {
                host: row?.smtpHost ?? "",
                port: row?.smtpPort ?? 587,
                secure: row?.smtpSecure ?? false,
                user: row?.smtpUser ?? "",
                hasPassword: Boolean(row?.smtpPasswordEnc),
                from: row?.mailFrom ?? "",
                updatedAt: row?.updatedAt ?? null,
            };
        });

    service.action({
        name: "smtpSettings",
        description: "The mail server settings. The password is never returned.",
        method: "GET",
        output: SmtpView,
        execute: function* () {
            yield* mailAdmin;
            return yield* readSmtp();
        },
    });

    service.action({
        name: "saveSmtpSettings",
        description:
            "Set the mail server. Leave the password out to keep it; send an empty one to clear it.",
        method: "PUT",
        input: Schema.Struct({
            host: Schema.String.check(
                Schema.isMinLength(1),
                Schema.isMaxLength(253),
                Schema.isPattern(HOST),
            ),
            port: Schema.Int.check(
                Schema.isGreaterThanOrEqualTo(1),
                Schema.isLessThanOrEqualTo(65535),
            ),
            secure: Schema.Boolean,
            user: Schema.String.check(Schema.isMaxLength(255)),
            password: Schema.optional(Schema.String.check(Schema.isMaxLength(1000))),
            from: Schema.String.check(Schema.isMinLength(3), Schema.isMaxLength(320)),
        }),
        output: SmtpView,
        execute: function* ({ input }) {
            yield* mailAdmin;
            const from = input.from.trim();
            if (!FROM.test(from))
                return yield* new BadRequest({
                    message: "From must be an address, or Name <address>",
                });
            const host = input.host.trim();
            // The mail server is reached from here, so it passes the same address rule as every other target.
            const refused = yield* Effect.promise(() => refuseTarget(net, host));
            if (refused)
                return yield* new BadRequest({
                    message:
                        "That address is private or reserved. Set UPTIME_ALLOW_PRIVATE_TARGETS=1 on the server to use a mail server on your network",
                });
            const fields = {
                smtpHost: host,
                smtpPort: input.port,
                smtpSecure: input.secure,
                smtpUser: input.user,
                mailFrom: from,
                updatedAt: Date.now(),
                updatedBy: (yield* Actor).user.id,
                // Absent keeps the stored password; empty clears it.
                ...(input.password === undefined
                    ? {}
                    : {
                          smtpPasswordEnc:
                              input.password === "" ? null : encryptSecret(secret, input.password),
                      }),
            };
            yield* Effect.promise(() =>
                db
                    .insert(instanceSettings)
                    .values({ id: SETTINGS_ID, ...fields })
                    .onConflictDoUpdate({ target: instanceSettings.id, set: fields }),
            );
            smtp?.invalidate();
            return yield* readSmtp();
        },
    });

    service.action({
        name: "smtpTest",
        description: "Send a test email to the caller's address",
        input: Schema.Struct({}),
        output: Schema.Struct({ ok: Schema.Boolean, error: Schema.NullOr(Schema.String) }),
        rateLimit: { per: "actor", max: 5, windowMs: 60_000 },
        execute: function* () {
            yield* mailAdmin;
            if (smtp && !(yield* Effect.promise(() => smtp.configured())))
                return { ok: false, error: "No mail server is configured" as string | null };
            const id = (yield* Actor).user.id;
            const [me] = yield* Effect.promise((): Promise<{ email: string }[]> =>
                db.select({ email: user.email }).from(user).where(eq(user.id, id)),
            );
            return yield* Effect.tryPromise({
                try: () =>
                    sendMail({
                        to: me!.email,
                        subject: "Uptime Kit test email",
                        text: "If you can read this, the mail server settings work.",
                    }),
                catch: (e) => e,
            }).pipe(
                Effect.as({ ok: true, error: null as string | null }),
                Effect.catch((e) =>
                    Effect.succeed({
                        ok: false,
                        error: e instanceof Error ? e.message : "The mail could not be sent",
                    }),
                ),
            );
        },
    });

    // PAGE PASSWORDS: the password is hashed with Bun.password. A right one buys a signed token that expires, which the page sends back;
    // nothing about a locked page is returned without it.

    const lockRow = (slug: string) =>
        Effect.promise(async () => {
            const [row] = await db
                .select({
                    id: statusPages.id,
                    title: statusPages.title,
                    logoUrl: statusPages.logoUrl,
                    footer: statusPages.footer,
                    customCss: statusPages.customCss,
                    theme: statusPages.theme,
                    passwordHash: statusPages.passwordHash,
                })
                .from(statusPages)
                .where(eq(statusPages.slug, slug));
            return row as
                | {
                      id: string;
                      title: string;
                      logoUrl: string;
                      footer: string;
                      customCss: string;
                      theme: (typeof PAGE_THEMES)[number];
                      passwordHash: string | null;
                  }
                | undefined;
        });

    service.action({
        name: "setPagePassword",
        description:
            "Ask for a password to see a status page, or clear it with an empty one. Locked pages have no feed and show nothing else until unlocked.",
        input: Schema.Struct({
            id: Schema.String,
            password: Schema.String.check(Schema.isMaxLength(200)),
        }),
        output: Schema.Struct({ locked: Schema.Boolean }),
        rateLimit: { per: "actor", max: 20, windowMs: 60_000 },
        execute: function* ({ input }) {
            const page = yield* ownPage(input.id, (yield* Actor).org.id);
            if (!page) return yield* new NotFound({ message: "No such status page" });
            if (input.password !== "" && input.password.length < 6)
                return yield* new BadRequest({
                    message: "A page password needs 6 characters or more",
                });
            const hash =
                input.password === ""
                    ? null
                    : yield* Effect.promise(() => Bun.password.hash(input.password, PASSWORD_COST));
            yield* Effect.promise(() =>
                db
                    .update(statusPages)
                    .set({ passwordHash: hash, locked: hash !== null })
                    .where(eq(statusPages.id, page.id)),
            );
            return { locked: hash !== null };
        },
    });

    service.action({
        name: "unlockPage",
        description:
            "Trade a status page's password for a token that opens it for 12 hours. Wrong tries are limited.",
        public: true,
        input: Schema.Struct({
            slug: Schema.String.check(Schema.isPattern(new RegExp(SLUG))),
            password: Schema.String.check(Schema.isMaxLength(200)),
        }),
        output: Schema.Struct({ token: Schema.String }),
        // One address cannot try many, and nobody can try a page's password many times however many addresses they use.
        rateLimit: [
            { per: "ip", max: 10, windowMs: 60_000 },
            { per: ({ input }) => `page:${input.slug}`, max: 30, windowMs: 60_000 },
        ],
        execute: function* ({ input }) {
            const page = yield* lockRow(input.slug);
            if (!page?.passwordHash) return yield* new NotFound({ message: "No such status page" });
            const right = yield* Effect.promise(() =>
                Bun.password.verify(input.password, page.passwordHash!),
            );
            if (!right) return yield* new Forbidden({ message: "That password is not right" });
            return {
                token: unlockToken(secret, { id: page.id, passwordHash: page.passwordHash }),
            };
        },
    });

    // The only call that needs no account: what an organization put on a page.
    service.action({
        name: "publicStatus",
        description:
            "A status page for the public: states and uptime, nothing private. A page with a password answers with its title and `locked` until given a token from unlockPage.",
        method: "GET",
        public: true,
        input: Schema.Struct({
            slug: Schema.String.check(Schema.isPattern(new RegExp(SLUG))),
            token: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
        }),
        output: PublicPage,
        execute: function* ({ input }) {
            const row = yield* lockRow(input.slug);
            if (!row) return yield* new NotFound({ message: "No such status page" });
            if (
                row.passwordHash &&
                !unlocked(secret, { id: row.id, passwordHash: row.passwordHash }, input.token)
            )
                return {
                    title: row.title,
                    description: "",
                    logoUrl: row.logoUrl,
                    footer: row.footer,
                    customCss: safeCss(row.customCss),
                    theme: row.theme,
                    locked: true,
                    overall: "unknown" as const,
                    groups: [],
                    incidents: [],
                    maintenance: [],
                    posts: [],
                };
            const page = yield* queries.publicPage(input.slug);
            if (!page) return yield* new NotFound({ message: "No such status page" });
            return page;
        },
    });

    // BADGES: a monitor shows a badge only once its owner turns badges on, which gives it a token nobody could guess.

    const BADGE_TTL_MS = 30_000;
    const dropBadge = (token: string) => cache.delete(`badge:${token}`).pipe(Effect.ignore);

    service.action({
        name: "setMonitorBadges",
        description:
            "Turn the public badges of a monitor on or off. On gives the token in their addresses; `rotate` changes it, so old addresses stop working.",
        input: Schema.Struct({
            id: Schema.String,
            enabled: Schema.Boolean,
            rotate: Schema.optional(Schema.Boolean),
        }),
        output: Schema.Struct({ token: Schema.NullOr(Schema.String) }),
        rateLimit: { per: "actor", max: 30, windowMs: 60_000 },
        execute: function* ({ input }) {
            const org = (yield* Actor).org.id;
            const [found] = yield* Effect.promise((): Promise<{ badgeToken: string | null }[]> =>
                db
                    .select({ badgeToken: monitors.badgeToken })
                    .from(monitors)
                    .where(and(eq(monitors.id, input.id), eq(monitors.orgId, org))),
            );
            if (!found) return yield* new NotFound({ message: "No such monitor" });
            const token = !input.enabled
                ? null
                : input.rotate || !found.badgeToken
                  ? Buffer.from(crypto.getRandomValues(new Uint8Array(18))).toString("base64url")
                  : found.badgeToken;
            if (token !== found.badgeToken) {
                yield* Effect.promise(() =>
                    db.update(monitors).set({ badgeToken: token }).where(eq(monitors.id, input.id)),
                );
                if (found.badgeToken) yield* dropBadge(found.badgeToken);
            }
            return { token };
        },
    });

    // IMPORT from Uptime Kuma, Gatus or Checkmate: upload, preview, then apply what the preview showed.

    const importer = createImporter({ db, net, baseURL, store: cache });
    let uptime: any;
    /** Runs one of the service's own operations as the caller, so an import meets the limits and checks a hand-made monitor does. */
    const asCaller = (caller: Caller) => (name: string, args?: unknown) =>
        app.runPromise(
            name
                .split(".")
                .reduce(
                    (o, key) => o[key],
                    (uptime ??= useService(service as any, { from: "import" })),
                )(args)
                .pipe(Effect.provideService(Actor, caller)),
        );
    /** An unreadable file or an expired preview is the person's to fix: a 400 with the sentence, not a crash. */
    const refusal = async <A>(run: () => Promise<A>) =>
        run().then(
            (value) => ({ ok: true as const, value }),
            (cause) => {
                if (cause instanceof ImportError || cause instanceof ApiError)
                    return { ok: false as const, message: cause.message };
                throw cause;
            },
        );
    const Named = (extra: Record<string, any>) =>
        Schema.Array(Schema.Struct({ name: Schema.String, ...extra }));

    service.action({
        name: "importPreview",
        description:
            "Read an Uptime Kuma backup or kuma.db, a Gatus config.yaml or a Checkmate export (or pull it from a Checkmate server) and say what an import would create. Nothing is created yet.",
        input: Schema.Struct({
            source: oneOf(SOURCES),
            file: Schema.optional(UploadedFile({ maxSize: MAX_DB_BYTES, accept: ["*/*"] })),
            text: Schema.optional(Schema.String.check(Schema.isMaxLength(MAX_TEXT_BYTES))),
            baseUrl: Schema.optional(Schema.String.check(Schema.isMaxLength(2048))),
            email: Schema.optional(Schema.String.check(Schema.isMaxLength(320))),
            password: Schema.optional(Schema.String.check(Schema.isMaxLength(500))),
        }),
        output: Schema.Struct({
            token: Schema.String,
            source: Schema.String,
            counts: Schema.Struct({
                monitors: Schema.Number,
                channels: Schema.Number,
                pages: Schema.Number,
                windows: Schema.Number,
                historyDays: Schema.Number,
            }),
            monitors: Schema.Array(
                Schema.Struct({
                    name: Schema.String,
                    type: Schema.String,
                    target: Schema.String,
                    group: Schema.String,
                }),
            ),
            channels: Schema.Array(Schema.Struct({ name: Schema.String, kind: Schema.String })),
            pages: Schema.Array(
                Schema.Struct({
                    title: Schema.String,
                    groups: Schema.Number,
                    domain: Schema.String,
                }),
            ),
            windows: Schema.Array(Schema.Struct({ title: Schema.String, kind: Schema.String })),
            warnings: Schema.Array(Schema.String),
            skipped: Schema.Array(
                Schema.Struct({ kind: Schema.String, name: Schema.String, reason: Schema.String }),
            ),
        }),
        // Parsing and a live pull cost something, so only a few a minute.
        rateLimit: { per: "actor", max: 10, windowMs: 60_000 },
        execute: function* ({ input }) {
            const org = (yield* Actor).org.id;
            const done = yield* Effect.promise(() =>
                refusal(async () => {
                    const login =
                        input.source === "checkmate" && input.baseUrl && !input.file && !input.text
                            ? {
                                  baseUrl: input.baseUrl,
                                  email: input.email ?? "",
                                  password: input.password ?? "",
                              }
                            : undefined;
                    return importer.preview(org, {
                        source: input.source as ImportSource,
                        text: input.text,
                        bytes: input.file
                            ? new Uint8Array(await input.file.arrayBuffer())
                            : undefined,
                        login,
                    });
                }),
            );
            if (!done.ok) return yield* new BadRequest({ message: done.message });
            return done.value;
        },
    });

    service.action({
        name: "importApply",
        description:
            "Create what a preview showed, as the monitors, channels, status pages and maintenance windows of the organization. Owners and admins only.",
        input: Schema.Struct({
            token: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
        }),
        output: Schema.Struct({
            created: Schema.Struct({
                monitors: Schema.Number,
                channels: Schema.Number,
                pages: Schema.Number,
                windows: Schema.Number,
            }),
            skipped: Named({ kind: Schema.String, reason: Schema.String }),
            errors: Named({ kind: Schema.String, error: Schema.String }),
            warnings: Schema.Array(Schema.String),
            pushUrls: Named({ url: Schema.String }),
            domains: Schema.Array(
                Schema.Struct({
                    page: Schema.String,
                    domain: Schema.String,
                    record: Schema.String,
                    value: Schema.String,
                }),
            ),
        }),
        rateLimit: { per: "actor", max: 3, windowMs: 60_000 },
        execute: function* ({ input }) {
            const caller = yield* Actor;
            // An import is a bulk write, so it needs the people who run the organization.
            if (!caller.org.role.split(",").some((r) => r === "owner" || r === "admin"))
                return yield* new Forbidden({ message: "Only an owner or admin can import" });
            const done = yield* Effect.promise(() =>
                refusal(() =>
                    importer.confirm({ call: asCaller(caller), orgId: caller.org.id }, input.token),
                ),
            );
            if (!done.ok) return yield* new BadRequest({ message: done.message });
            return done.value;
        },
    });

    // SCHEDULES

    const checkDue = defineSchedule({
        name: "check-due",
        // Six fields, seconds first: look every 5 seconds for monitors that are due.
        cron: "*/5 * * * * *",
        catchUp: "skip",
        run: () => run(checking.checkDue().pipe(Effect.asVoid)),
    });
    const prune = defineSchedule({
        name: "prune",
        cron: "17 3 * * *",
        run: () => checking.prune(),
    });

    const app = brick({
        services: [service],
        events: {
            listeners: createListeners({ db, events: service.events, run }),
            schedules: [checkDue, prune, ...(backupsOn() ? [backupSchedule(databaseUrl)] : [])],
            dispatch: options.dispatch ?? { intervalMs: 500 },
        },
        requestLogging: false,
        docs: false,
    });

    /** A plain route for every method, as 0.16's `all` was; a HEAD request is served by the GET one. */
    const mount = (path: string, handler: (request: Request) => Response | Promise<Response>) => {
        for (const method of ALL_METHODS)
            app.endpoint({
                method,
                path,
                handler: ({ request }) => Effect.promise(async () => handler(request)),
            });
    };

    // Sign up, sign in, sign out and the session: Better Auth's own routes.
    mount("/api/auth/*", (request) => auth.handler(request));
    // OAuth discovery for MCP clients, which looks for these at the origin root: the authorization server's and the /mcp resource's.
    mount("/.well-known/*", (request) => auth.handler(request));

    // Access for scripts and agents: the REST API and the MCP endpoint, by API key or (MCP) OAuth token.
    const api = createReadApi(queries, baseURL);
    // Every MCP tool, reads and writes, is a Brick tool of the service; the route authenticates, then hands the handler the caller.
    registerTools({ service, api, db, baseURL, importer, run: (effect) => app.runPromise(effect) });
    const mcpHandler = createMcpHandler({
        registry: createMcpRegistry({ services: [service] }),
        serverInfo: { name: "uptime-kit", version: "1.0.0" },
    });
    const apiRoutes = createApiRoutes({
        auth,
        db,
        api,
        mcp: (request) => app.runPromise(mcpHandler(request)),
        baseURL,
    });
    mount("/api/v1/*", apiRoutes.rest);
    mount("/mcp", apiRoutes.mcp);

    // The heartbeat of a push monitor: the secret in the address says which one. A job calls it as it runs, GET or POST.
    // `?status=down&msg=...` reports a failure, `?ping=<ms>` the time it took.
    const pushedAt = new Map<string, number>();
    mount("/api/push/*", async (request) => {
        const reply = (status: number, body: unknown) => Response.json(body, { status });
        if (!["GET", "POST", "HEAD"].includes(request.method))
            return reply(405, { ok: false, error: "use GET or POST" });
        const url = new URL(request.url);
        const token = decodeURIComponent(url.pathname.slice("/api/push/".length)).split("/")[0]!;
        const [found] = (
            token.length < 16
                ? []
                : await db
                      .select()
                      .from(monitors)
                      .where(and(eq(monitors.pushToken, token), eq(monitors.type, "push")))
        ) as (typeof monitors.$inferSelect)[];
        if (!found) return reply(404, { ok: false, error: "no such monitor" });
        if (found.paused) return reply(200, { ok: true, paused: true });
        const now = Date.now();
        // One a second is plenty for a heartbeat; a loop that hammers the address is told to slow down.
        if (now - (pushedAt.get(token) ?? 0) < 1000)
            return reply(429, { ok: false, error: "one push a second" });
        pushedAt.set(token, now);
        const down = url.searchParams.get("status") === "down";
        const ping = Number(url.searchParams.get("ping"));
        await app.runPromise(
            run(
                checking.record(
                    found,
                    {
                        ok: !down,
                        status: null,
                        latencyMs: Number.isFinite(ping) && ping > 0 ? Math.round(ping) : 0,
                        certDaysLeft: null,
                        error: down
                            ? (url.searchParams.get("msg") ?? "").slice(0, 200) || "reported down"
                            : null,
                    },
                    now,
                ),
            ),
        );
        return reply(200, { ok: true });
    });

    // The TLS proxy's question before it gets a certificate for a host (Caddy's on-demand `ask`):
    // yes only for a verified custom domain, so nobody can make it request certificates for any name.
    mount("/_domains/allowed", async (request) => {
        const domain = new URL(request.url).searchParams.get("domain")?.toLowerCase() ?? "";
        const slug = domain ? await Effect.runPromise(pageForDomain(domain)) : null;
        return new Response(null, { status: slug === null ? 404 : 200 });
    });

    // The built page, served from the same origin as the API (the session cookie needs one).
    // Always registered: a compiled server only runs the routes that existed when it was built.
    const hostOf = (request: Request) => new URL(request.url).hostname.toLowerCase();
    /** Whether the page this address shows asks search engines to skip it. */
    const hidden = async (request: Request) => {
        const { pathname } = new URL(request.url);
        const slug = /^\/status\/([^/]+)\/?$/.exec(pathname)?.[1];
        const host = hostOf(request);
        const where = slug
            ? eq(statusPages.slug, slug)
            : pathname === "/" && host !== appHost
              ? and(eq(statusPages.domain, host), isNotNull(statusPages.domainVerifiedAt))
              : undefined;
        if (!where) return false;
        const [row] = await db
            .select({ noindex: statusPages.noindex })
            .from(statusPages)
            .where(where);
        return row?.noindex === true;
    };
    const staticDir = options.staticDir ?? process.env.UPTIME_STATIC_DIR;
    const serve = staticDir
        ? staticHandler(staticDir, hidden)
        : async () => new Response("Not found", { status: 404 });

    // A page's feed: RSS 2.0 of its posts and incidents. A page with a password has none.
    const feedOf = async (slug: string | null) => {
        const found = slug ? await Effect.runPromise(queries.feed(slug)) : null;
        if (!found || found.page.passwordHash)
            return new Response("Not found", {
                status: 404,
                headers: { "cache-control": "no-store" },
            });
        const { page, items } = found;
        const link =
            page.domain && page.domainVerifiedAt
                ? `https://${page.domain}`
                : `${baseURL}/status/${page.slug}`;
        return new Response(
            rssFeed({ title: page.title, description: page.description, link }, items),
            {
                headers: {
                    "content-type": "application/rss+xml; charset=utf-8",
                    "cache-control": "public, max-age=60",
                    ...(page.noindex ? { "x-robots-tag": "noindex" } : {}),
                },
            },
        );
    };
    mount("/status/*", (request) => {
        const slug = /^\/status\/([a-z0-9][a-z0-9-]{0,62})\/rss$/.exec(
            new URL(request.url).pathname,
        )?.[1];
        return slug ? feedOf(slug) : serve(request);
    });
    // On a custom domain the feed is at the root, as the page is.
    mount("/rss", async (request) =>
        hostOf(request) === appHost
            ? serve(request)
            : feedOf(await Effect.runPromise(pageForDomain(hostOf(request)))),
    );

    // Badges: SVG, `/badge/<token>/status.svg`, `/uptime/<24h|7d|30d>.svg` and `/response-time.svg`. The figures are kept for a short while.
    mount("/badge/*", async (request) => {
        const url = new URL(request.url);
        const found =
            /^\/badge\/([A-Za-z0-9_-]{16,64})\/(status|uptime\/(?:24h|7d|30d)|response-time)\.svg$/.exec(
                url.pathname,
            );
        const gone = () =>
            new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
        if (!found || (request.method !== "GET" && request.method !== "HEAD")) return gone();
        const [, token, kind] = found as unknown as [string, string, BadgeKind];
        const key = `badge:${token}`;
        let figures = await app.runPromise(
            cache.get(key).pipe(
                Effect.map((v) =>
                    v ? (JSON.parse(v) as Parameters<typeof badgeContent>[1]) : null,
                ),
                Effect.orElseSucceed(() => null),
            ),
        );
        if (!figures) {
            figures = await Effect.runPromise(queries.badge(token));
            if (!figures) return gone();
            await app.runPromise(
                cache.put(key, JSON.stringify(figures), BADGE_TTL_MS).pipe(Effect.ignore),
            );
        }
        const label = url.searchParams.get("label")?.slice(0, 40) || undefined;
        const { label: l, value, color } = badgeContent(kind, figures, label);
        return new Response(badgeSvg(l, value, color), {
            headers: {
                "content-type": "image/svg+xml; charset=utf-8",
                "cache-control": "public, max-age=60",
                "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
                "x-content-type-options": "nosniff",
            },
        });
    });

    // Every other GET. Brick's own 404 holds `/*`, so the catch-all is spelled with a parameter; routes with a fixed segment still win.
    for (const path of ["/", "/:page", "/:page/*"])
        app.endpoint({
            method: "GET",
            path,
            handler: ({ request }) => Effect.promise(() => serve(request)),
        });

    return {
        app,
        auth,
        edition,
        database,
        /** The app's promise-based Drizzle client (Better Auth's too). Tests read and seed rows through it. */
        db,
        /** Check what is due now, as the `check-due` schedule does. For tests and scripts. In the app's runtime, so its events record. */
        checkDue: (now?: number) => app.runPromise(run(checking.checkDue(now))),
    };
}
