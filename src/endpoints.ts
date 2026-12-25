import * as Brick from "@brickkit/core";
import { and, eq, isNotNull } from "drizzle-orm";
import { existsSync } from "node:fs";
import { join, normalize, sep } from "node:path";
import { Effect } from "effect";
import { MAX_WEBHOOK_BYTES, parseWebhook } from "./alertmanager";
import { badgeContent, badgeSvg, type BadgeKind } from "./badges";
import { DAY_MS, storable } from "./logic";
import { pageLink, rssFeed } from "./pages";
import { SYNC_PATH } from "./protocol";
import { firstPaint } from "../web/shared/designs";
import { createApiRoutes } from "./routes";
import { readConfirmToken, readUnsubscribeToken, subscriptionPage } from "./subscribers";
import { Auth, Checks, Db, Queries, Reads, Settings } from "./services/uptime/context";
import { pageForDomain } from "./services/uptime/helpers";
import { monitors } from "./services/uptime/resources/monitor/monitors.table";
import { statusPages } from "./services/uptime/resources/status-page/status-pages.table";
import { statusSubscribers } from "./services/uptime/tables/status-subscribers.table";
import { cache, uptime } from "./services/uptime/uptime.service";
import { withProviderLimit } from "./sso";

interface PageHead {
    noindex: boolean;
    design: string;
    theme: string;
}

function staticHandler(dir: string, pageHead: (request: Request) => Promise<PageHead | null>) {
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
        const page = await pageHead(request);
        if (page)
            return new Response(
                (await Bun.file(join(root, "index.html")).text()).replace(
                    "</head>",
                    `<style>${firstPaint(page)}</style>${page.noindex ? '<meta name="robots" content="noindex" />' : ""}</head>`,
                ),
                {
                    headers: {
                        "content-type": "text/html; charset=utf-8",
                        "cache-control": "no-cache",
                        ...(page.noindex ? { "x-robots-tag": "noindex" } : {}),
                    },
                },
            );
        return new Response(Bun.file(join(root, "index.html")), {
            headers: { "cache-control": "no-cache" },
        });
    };
}

/** Where the built page is: the setting, else ./dist in a checkout that ran `bun run build`. */
export const staticDirFromEnv = (): string | undefined =>
    process.env.UPTIME_STATIC_DIR || (existsSync("dist/index.html") ? "dist" : undefined);

/** A refused input, said in full: which value, and what it may be. */
const explained = <E>(cause: E): E =>
    cause instanceof Brick.ValidationError && cause.errors.length > 0
        ? (new Brick.ValidationError({
              message: cause.errors
                  .map((e) => `${e.path.replace(/^\//, "")}: ${e.message}`.replace(/^: /, ""))
                  .join("; "),
              status: cause.status,
              errors: cause.errors,
          }) as E)
        : cause;

const BADGE_TTL_MS = 30_000;
export const CALLS_PER_MINUTE = 300;

/** The body as text, or null past `max` bytes, without holding more than that. */
async function readAtMost(request: Request, max: number): Promise<string | null> {
    if (Number(request.headers.get("content-length")) > max) return null;
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of request.body ?? []) {
        size += chunk.byteLength;
        if (size > max) return null;
        chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
}
const hostOf = (request: Request) => new URL(request.url).hostname.toLowerCase();

export function mountEndpoints(app: Brick.App, options: { staticDir?: string } = {}) {
    const mount = (
        path: string,
        handle: (request: Request) => Effect.Effect<Response, never, any>,
    ) => {
        for (const method of Brick.HTTP_METHODS)
            app.endpoint({ method, path, handler: ({ request }) => handle(request) });
    };

    mount("/api/auth/*", (request) =>
        Effect.gen(function* () {
            const auth = yield* Auth;
            return yield* Effect.promise(() =>
                withProviderLimit(request, async (r) => auth.handler(r)),
            );
        }),
    );
    // OAuth discovery for MCP clients, which looks for these at the origin root: the authorization server's and the /mcp resource's.
    mount("/.well-known/*", (request) =>
        Effect.gen(function* () {
            const auth = yield* Auth;
            return yield* Effect.promise(async () => auth.handler(request));
        }),
    );

    const tools = Brick.createMcpRegistry({ services: [uptime] });
    const mcpHandler = Brick.createMcpHandler({
        // Brick answers an agent "Validation failed" and keeps to itself which value and why.
        registry: {
            ...tools,
            callTool: (name, args, context) =>
                tools
                    .callTool(name, args, context)
                    .pipe(Effect.mapError((cause) => explained(cause))),
        },
        serverInfo: { name: "wakebird", version: "1.0.0" },
    });
    const apiRoutes = Effect.gen(function* () {
        const { baseURL } = yield* Settings;
        return createApiRoutes({
            auth: yield* Auth,
            db: yield* Db,
            api: yield* Reads,
            mcp: (request) => app.runPromise(mcpHandler(request)),
            baseURL,
        });
    });
    mount("/api/v1/*", (request) =>
        Effect.gen(function* () {
            const routes = yield* apiRoutes;
            return yield* Effect.promise(async () => routes.rest(request));
        }),
    );
    mount("/mcp", (request) =>
        Effect.gen(function* () {
            const routes = yield* apiRoutes;
            return yield* Effect.promise(async () => routes.mcp(request));
        }),
    );

    // A worker calls every 2 seconds, or every 200 ms while it is behind. Several may share one address.
    app.endpoint({
        method: "POST",
        path: SYNC_PATH,
        rateLimit: { per: "ip", max: 1200, windowMs: 60_000 },
        maxBodyBytes: 512 * 1024,
        handler: ({ request, body }) =>
            Effect.gen(function* () {
                const checks = yield* Checks;
                const token = /^Bearer\s+(wbw_[A-Za-z0-9_-]{1,100})$/i.exec(
                    request.headers.get("authorization") ?? "",
                )?.[1];
                const answer = yield* checks.rounds.sync(token ?? null, body).pipe(Effect.orDie);
                return Response.json(answer.body, {
                    status: answer.status,
                    headers: { "cache-control": "no-store" },
                });
            }),
    });

    const pushedAt = new Map<string, number>();
    mount("/api/push/*", (request) =>
        Effect.gen(function* () {
            const db = yield* Db;
            const checks = yield* Checks;
            const reply = (status: number, body: unknown) => Response.json(body, { status });
            if (!["GET", "POST", "HEAD"].includes(request.method))
                return reply(405, { ok: false, error: "use GET or POST" });
            const url = new URL(request.url);
            const token = decodeURIComponent(url.pathname.slice("/api/push/".length)).split(
                "/",
            )[0]!;
            const [found] = (yield* Effect.promise(async () =>
                token.length < 16
                    ? []
                    : await db
                          .select()
                          .from(monitors)
                          .where(and(eq(monitors.pushToken, token), eq(monitors.type, "push"))),
            )) as (typeof monitors.$inferSelect)[];
            if (!found) return reply(404, { ok: false, error: "no such monitor" });
            if (found.paused) return reply(200, { ok: true, paused: true });
            const now = Date.now();
            if (now - (pushedAt.get(token) ?? 0) < 1000)
                return reply(429, { ok: false, error: "one push a second" });
            pushedAt.set(token, now);
            const down = url.searchParams.get("status") === "down";
            const ping = Number(url.searchParams.get("ping"));
            yield* checks
                .record(
                    found,
                    {
                        ok: !down,
                        status: null,
                        latencyMs: ping > 0 ? Math.round(Math.min(ping, DAY_MS)) : 0,
                        certDaysLeft: null,
                        error: down
                            ? storable(url.searchParams.get("msg") ?? "").slice(0, 200) ||
                              "reported down"
                            : null,
                    },
                    now,
                )
                .pipe(Effect.orDie);
            return reply(200, { ok: true });
        }),
    );

    const calls = new Map<string, { from: number; count: number }>();
    mount("/api/alertmanager/*", (request) =>
        Effect.gen(function* () {
            const db = yield* Db;
            const checks = yield* Checks;
            const reply = (status: number, body: unknown, headers?: HeadersInit) =>
                Response.json(body, { status, headers });
            if (request.method !== "POST") return reply(405, { ok: false, error: "use POST" });
            const token = new URL(request.url).pathname.slice("/api/alertmanager/".length);
            const [found] = (yield* Effect.promise(async () =>
                !/^[A-Za-z0-9_-]{32}$/.test(token)
                    ? []
                    : await db
                          .select()
                          .from(monitors)
                          .where(
                              and(eq(monitors.pushToken, token), eq(monitors.type, "alertmanager")),
                          ),
            )) as (typeof monitors.$inferSelect)[];
            if (!found) return reply(404, { ok: false, error: "no such monitor" });
            const now = Date.now();
            const seen = calls.get(token);
            const window = seen && now - seen.from < 60_000 ? seen : { from: now, count: 0 };
            calls.set(token, window);
            // Many groups can notify at once, so the limit is for a burst, not for a steady beat.
            if (++window.count > CALLS_PER_MINUTE)
                return reply(
                    429,
                    { ok: false, error: `over ${CALLS_PER_MINUTE} calls a minute` },
                    { "retry-after": String(Math.ceil((window.from + 60_000 - now) / 1000)) },
                );
            if (found.paused) return reply(200, { ok: true, paused: true });
            const body = yield* Effect.promise(() => readAtMost(request, MAX_WEBHOOK_BYTES));
            if (body === null) return reply(413, { ok: false, error: "the call is over 2 MB" });
            const alerts = parseWebhook(body);
            if (!alerts)
                return reply(400, {
                    ok: false,
                    error: "expected Alertmanager's webhook body, version 4",
                });
            yield* checks.heed(found, alerts).pipe(Effect.orDie);
            return reply(200, { ok: true });
        }),
    );

    // The TLS proxy's question before it gets a certificate for a host (Caddy's on-demand `ask`):
    // yes only for a verified custom domain, so nobody can make it request certificates for any name.
    mount("/_domains/allowed", (request) =>
        Effect.gen(function* () {
            const domain = new URL(request.url).searchParams.get("domain")?.toLowerCase() ?? "";
            const slug = domain ? yield* pageForDomain(domain) : null;
            return new Response(null, { status: slug === null ? 404 : 200 });
        }),
    );

    const pageHead = (db: any, appHost: string) => async (request: Request) => {
        const { pathname } = new URL(request.url);
        const slug = /^\/status\/([^/]+)\/?$/.exec(pathname)?.[1];
        const host = hostOf(request);
        const where = slug
            ? eq(statusPages.slug, slug)
            : pathname === "/" && host !== appHost
              ? and(eq(statusPages.domain, host), isNotNull(statusPages.domainVerifiedAt))
              : undefined;
        if (!where) return null;
        const [row] = (await db
            .select({
                noindex: statusPages.noindex,
                design: statusPages.design,
                theme: statusPages.theme,
            })
            .from(statusPages)
            .where(where)) as PageHead[];
        return row ?? null;
    };
    const staticDir = options.staticDir ?? staticDirFromEnv();
    const serve = (request: Request) =>
        Effect.gen(function* () {
            if (!staticDir) return new Response("Not found", { status: 404 });
            const db = yield* Db;
            const { appHost } = yield* Settings;
            return yield* Effect.promise(() =>
                staticHandler(staticDir, pageHead(db, appHost))(request),
            );
        });

    const feedOf = (slug: string | null) =>
        Effect.gen(function* () {
            const queries = yield* Queries;
            const { baseURL } = yield* Settings;
            const found = slug ? yield* queries.feed(slug) : null;
            if (!found || found.page.passwordHash)
                return new Response("Not found", {
                    status: 404,
                    headers: { "cache-control": "no-store" },
                });
            const { page, items } = found;
            const link = pageLink(baseURL, page);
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
        });
    mount("/status/*", (request) => {
        const slug = /^\/status\/([a-z0-9][a-z0-9-]{0,62})\/rss$/.exec(
            new URL(request.url).pathname,
        )?.[1];
        return slug ? feedOf(slug) : serve(request);
    });
    mount("/rss", (request) =>
        Effect.gen(function* () {
            const { appHost } = yield* Settings;
            return hostOf(request) === appHost
                ? yield* serve(request)
                : yield* feedOf(yield* pageForDomain(hostOf(request)));
        }),
    );

    mount("/badge/*", (request) =>
        Effect.gen(function* () {
            const queries = yield* Queries;
            const url = new URL(request.url);
            const found =
                /^\/badge\/([A-Za-z0-9_-]{16,64})\/(status|uptime\/(?:24h|7d|30d)|response-time)\.svg$/.exec(
                    url.pathname,
                );
            const gone = () =>
                new Response("Not found", {
                    status: 404,
                    headers: { "cache-control": "no-store" },
                });
            if (!found || (request.method !== "GET" && request.method !== "HEAD")) return gone();
            const [, token, kind] = found as unknown as [string, string, BadgeKind];
            const key = `badge:${token}`;
            let figures = yield* cache.get(key).pipe(
                Effect.map((v) =>
                    v ? (JSON.parse(v) as Parameters<typeof badgeContent>[1]) : null,
                ),
                Effect.orElseSucceed(() => null),
            );
            if (!figures) {
                figures = yield* queries.badge(token);
                if (!figures) return gone();
                yield* cache.put(key, JSON.stringify(figures), BADGE_TTL_MS).pipe(Effect.ignore);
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
        }),
    );

    // The links in a subscriber's mail. GET only shows a button, because mail scanners open links.
    // POST does the thing, and is also what a mail client's one-click unsubscribe sends.
    const subscription = (request: Request) =>
        Effect.gen(function* () {
            const db = yield* Db;
            const { secret, baseURL } = yield* Settings;
            const url = new URL(request.url);
            const what = url.pathname.replace(/^\/subscription\//, "");
            const token = url.searchParams.get("token") ?? "";
            const html = (status: number, view: Parameters<typeof subscriptionPage>[0]) =>
                new Response(subscriptionPage(view), {
                    status,
                    headers: {
                        "content-type": "text/html; charset=utf-8",
                        "cache-control": "no-store",
                        "referrer-policy": "no-referrer",
                        "x-robots-tag": "noindex",
                        "content-security-policy":
                            "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
                    },
                });
            const gone = () =>
                html(404, {
                    heading: "This link no longer works",
                    text: "It has expired or was already used. You can subscribe again on the status page.",
                });
            const confirming = what === "confirm";
            if (!confirming && what !== "unsubscribe") return gone();
            if (!["GET", "HEAD", "POST"].includes(request.method))
                return new Response(null, { status: 405, headers: { allow: "GET, POST" } });
            const id = confirming
                ? readConfirmToken(secret, token)
                : readUnsubscribeToken(secret, token);
            if (!id) return gone();
            const [found] = (yield* Effect.promise(async () =>
                db
                    .select({ confirmedAt: statusSubscribers.confirmedAt, page: statusPages })
                    .from(statusSubscribers)
                    .innerJoin(statusPages, eq(statusPages.id, statusSubscribers.pageId))
                    .where(eq(statusSubscribers.id, id)),
            )) as { confirmedAt: number | null; page: typeof statusPages.$inferSelect }[];
            const unsubscribed = {
                heading: "You are unsubscribed",
                text: "No more mail will come to this address from that page.",
            };
            if (!found) return confirming ? gone() : html(200, unsubscribed);
            const { title } = found.page;
            const link = pageLink(baseURL, found.page);
            if (request.method !== "POST")
                return html(
                    200,
                    confirming
                        ? {
                              heading: "Confirm your subscription",
                              text: `Get email updates from ${title}.`,
                              button: "Confirm",
                          }
                        : {
                              heading: "Unsubscribe",
                              text: `Stop email updates from ${title}.`,
                              button: "Unsubscribe",
                          },
                );
            if (!confirming) {
                yield* Effect.promise(async () =>
                    db.delete(statusSubscribers).where(eq(statusSubscribers.id, id)),
                );
                return html(200, { ...unsubscribed, link });
            }
            if (found.confirmedAt === null)
                yield* Effect.promise(async () =>
                    db
                        .update(statusSubscribers)
                        .set({ confirmedAt: Date.now() })
                        .where(eq(statusSubscribers.id, id)),
                );
            return html(200, {
                heading: "You are subscribed",
                text: `Updates from ${title} will come by email. Every mail has a link to unsubscribe.`,
                link,
            });
        });
    for (const method of Brick.HTTP_METHODS)
        app.endpoint({
            method,
            path: "/subscription/*",
            maxBodyBytes: 1024,
            rateLimit: { per: "ip", max: 120, windowMs: 60_000 },
            handler: ({ request }) => subscription(request),
        });

    // Every other GET. Brick's own 404 holds `/*`, so the catch-all is spelled with a parameter; routes with a fixed segment still win.
    for (const path of ["/", "/:page", "/:page/*"])
        app.endpoint({ method: "GET", path, handler: ({ request }) => serve(request) });
}
