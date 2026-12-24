import * as Brick from "@brickkit/core";
import { and, eq, isNotNull } from "drizzle-orm";
import { join, normalize, sep } from "node:path";
import { Effect } from "effect";
import { createReadApi } from "./api";
import { badgeContent, badgeSvg, type BadgeKind } from "./badges";
import { backupsOn } from "./backup";
import { rssFeed } from "./pages";
import { createApiRoutes } from "./routes";
import { toolHelpers } from "./tools";
import { createKit, type MonitorAppOptions } from "./services/uptime/kit";
import { statusPages } from "./services/uptime/resources/status-page/status-pages.table";
import { monitors } from "./services/uptime/resources/monitor/monitors.table";
import { addMonitorResource } from "./services/uptime/resources/monitor/monitor.resource";
import { addIncidentResource } from "./services/uptime/resources/incident/incident.resource";
import { addChannelResource } from "./services/uptime/resources/channel/channel.resource";
import { addStatusPageResource } from "./services/uptime/resources/status-page/status-page.resource";
import { addStatusPostResource } from "./services/uptime/resources/status-post/status-post.resource";
import { addMaintenanceResource } from "./services/uptime/resources/maintenance/maintenance.resource";
import { addWorkspace } from "./services/uptime/actions/workspace.action";
import { addOverview } from "./services/uptime/actions/overview.action";
import { addMonitorDetail } from "./services/uptime/actions/monitor-detail.action";
import { addCheck } from "./services/uptime/actions/check.action";
import { addTestChannel } from "./services/uptime/actions/test-channel.action";
import { addRotateChannelSecret } from "./services/uptime/actions/rotate-channel-secret.action";
import { addCreateApiKey } from "./services/uptime/actions/create-api-key.action";
import { addInstance } from "./services/uptime/actions/instance.action";
import { addSetPageDomain } from "./services/uptime/actions/set-page-domain.action";
import { addVerifyPageDomain } from "./services/uptime/actions/verify-page-domain.action";
import { addSmtpSettings } from "./services/uptime/actions/smtp-settings.action";
import { addSaveSmtpSettings } from "./services/uptime/actions/save-smtp-settings.action";
import { addSmtpTest } from "./services/uptime/actions/smtp-test.action";
import { addSetPagePassword } from "./services/uptime/actions/set-page-password.action";
import { addUnlockPage } from "./services/uptime/actions/unlock-page.action";
import { addPublicStatus } from "./services/uptime/actions/public-status.action";
import { addSetMonitorBadges } from "./services/uptime/actions/set-monitor-badges.action";
import { addImportPreview } from "./services/uptime/actions/import-preview.action";
import { addImportApply } from "./services/uptime/actions/import-apply.action";
import { addCheckDueSchedule } from "./services/uptime/schedules/check-due.schedule";
import { addPruneSchedule } from "./services/uptime/schedules/prune.schedule";
import { addBackupSchedule } from "./services/uptime/schedules/backup.schedule";
import { addOpenIncident } from "./services/uptime/listeners/open-incident.listener";
import { addCloseIncident } from "./services/uptime/listeners/close-incident.listener";
import { addNotify } from "./services/uptime/listeners/notify.listener";
import { addListMonitorsTool } from "./services/uptime/tools/list-monitors.tool";
import { addGetMonitorTool } from "./services/uptime/tools/get-monitor.tool";
import { addListIncidentsTool } from "./services/uptime/tools/list-incidents.tool";
import { addGetStatusPageTool } from "./services/uptime/tools/get-status-page.tool";
import { addRecentChangesTool } from "./services/uptime/tools/recent-changes.tool";
import { addListChannelsTool } from "./services/uptime/tools/list-channels.tool";
import { addCreateMonitorsTool } from "./services/uptime/tools/create-monitors.tool";
import { addUpdateMonitorTool } from "./services/uptime/tools/update-monitor.tool";
import { addPauseMonitorTool } from "./services/uptime/tools/pause-monitor.tool";
import { addDeleteMonitorTool } from "./services/uptime/tools/delete-monitor.tool";
import { addCheckMonitorNowTool } from "./services/uptime/tools/check-monitor-now.tool";
import { addCreateChannelTool } from "./services/uptime/tools/create-channel.tool";
import { addDeleteChannelTool } from "./services/uptime/tools/delete-channel.tool";
import { addTestChannelTool } from "./services/uptime/tools/test-channel.tool";
import { addCreateStatusPageTool } from "./services/uptime/tools/create-status-page.tool";
import { addUpdateStatusPageTool } from "./services/uptime/tools/update-status-page.tool";
import { addSetMonitorBadgesTool } from "./services/uptime/tools/set-monitor-badges.tool";
import { addPostStatusUpdateTool } from "./services/uptime/tools/post-status-update.tool";
import { addSetupMonitoringTool } from "./services/uptime/tools/setup-monitoring.tool";
import { addImportConfigTool } from "./services/uptime/tools/import-config.tool";

export type { MonitorAppOptions };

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
    const kit = createKit(options);
    const {
        service,
        auth,
        db,
        edition,
        database,
        appHost,
        baseURL,
        cache,
        run,
        queries,
        checking,
        pageForDomain,
    } = kit;

    addMonitorResource(kit);
    addIncidentResource(kit);
    addChannelResource(kit);
    addStatusPageResource(kit);
    addStatusPostResource(kit);
    addMaintenanceResource(kit);

    addWorkspace(kit);
    addOverview(kit);
    addMonitorDetail(kit);
    addCheck(kit);
    addTestChannel(kit);
    addRotateChannelSecret(kit);
    addCreateApiKey(kit);
    addInstance(kit);
    addSetPageDomain(kit);
    addVerifyPageDomain(kit);
    addSmtpSettings(kit);
    addSaveSmtpSettings(kit);
    addSmtpTest(kit);
    addSetPagePassword(kit);
    addUnlockPage(kit);
    addPublicStatus(kit);
    addSetMonitorBadges(kit);
    addImportPreview(kit);
    addImportApply(kit);

    addCheckDueSchedule(kit);
    addPruneSchedule(kit);

    if (backupsOn()) addBackupSchedule(kit);
    addOpenIncident(kit);
    addCloseIncident(kit);
    addNotify(kit);

    const appOptions = {
        services: [service] as const,
        events: {
            dispatch: options.dispatch ?? { intervalMs: 500 },
        },
        requestLogging: false,
        docs: false,
    };

    const mountEndpoints = (app: Brick.App) => {
        kit.attach(app);
        const mount = (
            path: string,
            handler: (request: Request) => Response | Promise<Response>,
        ) => {
            for (const method of Brick.HTTP_METHODS)
                app.endpoint({
                    method,
                    path,
                    handler: ({ request }) => Effect.promise(async () => handler(request)),
                });
        };

        mount("/api/auth/*", (request) => auth.handler(request));
        // OAuth discovery for MCP clients, which looks for these at the origin root: the authorization server's and the /mcp resource's.
        mount("/.well-known/*", (request) => auth.handler(request));

        const api = createReadApi(queries, baseURL);
        const toolKit = { ...kit, ...toolHelpers(kit, api) };
        addListMonitorsTool(toolKit);
        addGetMonitorTool(toolKit);
        addListIncidentsTool(toolKit);
        addGetStatusPageTool(toolKit);
        addRecentChangesTool(toolKit);
        addListChannelsTool(toolKit);
        addCreateMonitorsTool(toolKit);
        addUpdateMonitorTool(toolKit);
        addPauseMonitorTool(toolKit);
        addDeleteMonitorTool(toolKit);
        addCheckMonitorNowTool(toolKit);
        addCreateChannelTool(toolKit);
        addDeleteChannelTool(toolKit);
        addTestChannelTool(toolKit);
        addCreateStatusPageTool(toolKit);
        addUpdateStatusPageTool(toolKit);
        addSetMonitorBadgesTool(toolKit);
        addPostStatusUpdateTool(toolKit);
        addSetupMonitoringTool(toolKit);
        addImportConfigTool(toolKit);
        const mcpHandler = Brick.createMcpHandler({
            registry: Brick.createMcpRegistry({ services: [service] }),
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

        const pushedAt = new Map<string, number>();
        mount("/api/push/*", async (request) => {
            const reply = (status: number, body: unknown) => Response.json(body, { status });
            if (!["GET", "POST", "HEAD"].includes(request.method))
                return reply(405, { ok: false, error: "use GET or POST" });
            const url = new URL(request.url);
            const token = decodeURIComponent(url.pathname.slice("/api/push/".length)).split(
                "/",
            )[0]!;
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
                                ? (url.searchParams.get("msg") ?? "").slice(0, 200) ||
                                  "reported down"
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

        // Always registered: a compiled server only runs the routes that existed when it was built.
        const hostOf = (request: Request) => new URL(request.url).hostname.toLowerCase();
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
        mount("/rss", async (request) =>
            hostOf(request) === appHost
                ? serve(request)
                : feedOf(await Effect.runPromise(pageForDomain(hostOf(request)))),
        );

        const BADGE_TTL_MS = 30_000;
        mount("/badge/*", async (request) => {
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
    };

    return {
        appOptions,
        mountEndpoints,
        auth,
        edition,
        database,
        db,
        checkDue: (now?: number) => kit.runPromise(run(checking.checkDue(now))),
    };
}
