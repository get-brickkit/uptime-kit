import { badgeUrls } from "./badges";
import { asc, eq } from "drizzle-orm";
import { Effect } from "effect";
import type { Auth } from "./auth";
import { member } from "./auth-schema";
import type { MonitorView, createQueries } from "./queries";

type Queries = ReturnType<typeof createQueries>;

const iso = (ms: number) => new Date(ms).toISOString();
const isoOrNull = (ms: number | null) => (ms === null ? null : iso(ms));

/** A failure the caller can read: the HTTP status, a stable code and a sentence. */
export class ApiError extends Error {
    constructor(
        readonly status: number,
        readonly code: string,
        message: string,
    ) {
        super(message);
    }
}

export const jsonResponse = (body: unknown, status = 200, headers: HeadersInit = {}) =>
    Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });

export const errorResponse = (
    status: number,
    code: string,
    message: string,
    headers?: HeadersInit,
) => jsonResponse({ error: { code, message } }, status, headers);

/** The monitor as the API shows it: the same redacted target as the dashboard, times as ISO strings. */
const monitorSummary = (m: typeof MonitorView.Type) => ({
    id: m.id,
    name: m.name,
    type: m.type,
    target: m.target,
    description: m.description,
    group: m.group,
    tags: m.tags,
    state: m.state,
    paused: m.paused,
    maintenance: m.maintenance,
    uptime24h: m.uptime24h,
    uptime30d: m.uptime30d,
    avgResponseMs: m.avgLatencyMs,
    lastCheck: m.last
        ? {
              at: iso(m.last.at),
              ok: m.last.ok,
              status: m.last.status,
              responseMs: m.last.latencyMs,
              error: m.last.error,
          }
        : null,
});

const since = (value: string | null | undefined): number | null => {
    if (value === null || value === undefined || value === "") return null;
    const ms = value.length <= 40 ? Date.parse(value) : NaN;
    if (Number.isNaN(ms))
        throw new ApiError(
            400,
            "bad_request",
            "since must be an ISO 8601 time, such as 2026-01-31T12:00:00Z",
        );
    return ms;
};

/**
 * What an organization's data looks like to an API key or an agent. Every call is scoped to `orgId`,
 * which the caller's credential names; another organization's ids are as good as missing (404).
 */
export function createReadApi(queries: Queries, baseURL = "") {
    const run = <A>(effect: Effect.Effect<A, unknown>) => Effect.runPromise(effect);

    const pageSummary = async (orgId: string, slug: string) => {
        const pages = await run(queries.pageList(orgId));
        const own = pages.find((p) => p.slug === slug);
        const page = own ? await run(queries.publicPage(slug)) : null;
        if (!page) throw new ApiError(404, "not_found", "No such status page");
        return {
            slug,
            title: page.title,
            description: page.description,
            overall: page.overall,
            groups: page.groups.map((g) => ({
                name: g.name,
                monitors: g.monitors.map((m) => ({
                    name: m.name,
                    state: m.state,
                    uptime90d: m.uptime90d,
                })),
            })),
            openIncidents: page.incidents.map((i) => ({ monitor: i.monitor, since: iso(i.since) })),
            maintenance: page.maintenance.map((w) => ({
                title: w.title,
                startsAt: iso(w.startsAt),
                endsAt: isoOrNull(w.endsAt),
            })),
            posts: page.posts.map((p) => ({
                title: p.title,
                body: p.body,
                severity: p.severity,
                resolved: p.resolved,
                createdAt: iso(p.createdAt),
            })),
        };
    };

    return {
        listMonitors: async (orgId: string) => {
            const { monitors } = await run(queries.overview(orgId));
            return { monitors: monitors.map(monitorSummary) };
        },

        getMonitor: async (orgId: string, id: string) => {
            const now = Date.now();
            const found = await run(queries.one(orgId, id, now));
            if (!found) throw new ApiError(404, "not_found", "No such monitor");
            const detail = await run(queries.detail(orgId, id, now));
            return {
                ...monitorSummary(found),
                // Public badge addresses, while the owner has badges on for this monitor.
                badges: found.badgeToken ? badgeUrls(baseURL, found.badgeToken) : null,
                recentChecks: found.heartbeats
                    .map((b) => ({
                        at: iso(b.at),
                        ok: b.ok,
                        responseMs: b.latencyMs,
                        maintenance: b.maintenance,
                    }))
                    .reverse(),
                // Ten minute buckets over the last 24 hours, oldest first.
                responseTimes: (detail?.series ?? []).map((s) => ({
                    at: iso(s.t),
                    avgResponseMs: s.latencyMs,
                    down: s.down,
                })),
                dailyUptime: detail?.days ?? [],
                incidents: (detail?.incidents ?? []).map((i) => ({
                    id: i.id,
                    startedAt: iso(i.startedAt),
                    resolvedAt: isoOrNull(i.resolvedAt),
                    durationMs: i.durationMs,
                    reason: i.reason,
                })),
            };
        },

        listIncidents: async (
            orgId: string,
            filter: { state?: string | null; since?: string | null },
        ) => {
            const state = filter.state ?? "all";
            if (state !== "open" && state !== "all")
                throw new ApiError(400, "bad_request", "state must be open or all");
            const rows = await run(
                queries.incidentList(orgId, { open: state === "open", since: since(filter.since) }),
            );
            return {
                incidents: rows.map((i) => ({
                    id: i.id,
                    monitorId: i.monitorId,
                    monitor: i.monitorName,
                    open: i.resolvedAt === null,
                    startedAt: iso(i.startedAt),
                    resolvedAt: isoOrNull(i.resolvedAt),
                    durationMs: i.durationMs,
                    reason: i.reason,
                })),
            };
        },

        listStatusPages: async (orgId: string) => {
            const pages = await run(queries.pageList(orgId));
            return { statusPages: await Promise.all(pages.map((p) => pageSummary(orgId, p.slug))) };
        },

        getStatusPage: (orgId: string, slug: string) => pageSummary(orgId, slug),

        recentChanges: async (orgId: string, sinceValue: string | null | undefined) => {
            const from = since(sinceValue);
            if (from === null)
                throw new ApiError(400, "bad_request", "since is required: an ISO 8601 time");
            const list = await run(queries.changes(orgId, from));
            return {
                changes: list.map((c) => ({
                    at: iso(c.at),
                    event: c.event,
                    monitorId: c.monitorId,
                    monitor: c.monitor,
                    detail: c.detail,
                })),
            };
        },
    };
}
export type ReadApi = ReturnType<typeof createReadApi>;

/** Who is calling an API route: the organization whose data they may read, and whether they may also change it. */
export interface Caller {
    orgId: string;
    write: boolean;
    /** Who the changes are made as: the person an OAuth token was issued to, or `key:<id>`. */
    actor: string;
}

/** The key sent as `Authorization: Bearer` or `x-api-key`, or null. */
export const credentialOf = (request: Request): string | null => {
    const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "");
    return bearer?.[1] ?? request.headers.get("x-api-key")?.trim() ?? null;
};

/** The API key's organization and whether it may write, or the refusal to send: 401 for a missing, unknown, disabled or expired key, 429 over its rate limit. */
export async function authenticateKey(auth: Auth, key: string): Promise<Caller> {
    const result = await auth.api.verifyApiKey({
        body: { key, permissions: { monitors: ["read"] } },
    });
    if (result.valid && result.key) {
        const monitorsAllowed = (result.key.permissions as Record<string, string[]> | null)
            ?.monitors;
        return {
            orgId: result.key.referenceId,
            write: monitorsAllowed?.includes("write") ?? false,
            actor: `key:${result.key.id}`,
        };
    }
    const error = result.error as { code?: string } | null;
    if (error?.code === "RATE_LIMITED")
        throw new ApiError(
            429,
            "rate_limited",
            "This key is over its rate limit; try again shortly",
        );
    throw new ApiError(401, "unauthorized", "Missing, invalid or expired API key");
}

/** The organization a signed-in person works in over OAuth, where no session picks one: their oldest team. */
export async function firstOrgOf(db: any, userId: string): Promise<string | null> {
    const [first] = await db
        .select({ orgId: member.organizationId })
        .from(member)
        .where(eq(member.userId, userId))
        .orderBy(asc(member.createdAt))
        .limit(1);
    return first?.orgId ?? null;
}

/** `GET /api/v1/...`: the read API. `caller` was found by the route that mounts it. */
export async function readRoute(api: ReadApi, caller: Caller, request: Request): Promise<Response> {
    try {
        if (request.method !== "GET")
            return errorResponse(405, "method_not_allowed", "The API is read-only", {
                allow: "GET",
            });
        const url = new URL(request.url);
        const path = url.pathname.replace(/^\/api\/v1/, "").replace(/\/+$/, "");
        const param = (name: string) => url.searchParams.get(name);
        if (path === "/monitors") return jsonResponse(await api.listMonitors(caller.orgId));
        const one = /^\/monitors\/([^/]{1,100})$/.exec(path);
        if (one)
            return jsonResponse(await api.getMonitor(caller.orgId, decodeURIComponent(one[1]!)));
        if (path === "/incidents")
            return jsonResponse(
                await api.listIncidents(caller.orgId, {
                    state: param("state"),
                    since: param("since"),
                }),
            );
        if (path === "/status-pages") return jsonResponse(await api.listStatusPages(caller.orgId));
        return errorResponse(404, "not_found", "No such endpoint");
    } catch (cause) {
        if (cause instanceof ApiError)
            return errorResponse(cause.status, cause.code, cause.message);
        throw cause;
    }
}
