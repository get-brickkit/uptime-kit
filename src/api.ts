import { isLocated } from "../web/shared/locations";
import { badgeUrls } from "./badges";
import { asc, eq } from "drizzle-orm";
import { Effect } from "effect";
import type { Auth } from "./auth";
import { member } from "./auth-schema";
import { MONITOR_KINDS } from "../web/shared/monitor-types";
import type { MonitorView, createQueries } from "./queries";

type Queries = ReturnType<typeof createQueries>;

const iso = (ms: number) => new Date(ms).toISOString();
const isoOrNull = (ms: number | null) => (ms === null ? null : iso(ms));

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

/** An Alertmanager monitor is never asked anything, so it has no response time to report. */
const timed = (m: typeof MonitorView.Type) => MONITOR_KINDS[m.type].source !== "alerts";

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
    // Only for a monitor checked from more than the server. `checked` false: its state is old news.
    // `decided` false: too few locations answered the last round, so the state is the one before.
    ...(!isLocated(m)
        ? {}
        : {
              locationIds: m.locationIds,
              locationRule: m.locationRule,
              checked: !m.unchecked,
              decided: !m.undecided,
              broken: m.broken.map((b) => ({ location: b.name, at: iso(b.at) })),
          }),
    uptime24h: m.uptime24h,
    uptime30d: m.uptime30d,
    avgResponseMs: m.avgLatencyMs,
    ...(timed(m)
        ? {}
        : {
              matchers: m.matchers,
              alertExpiryHours: m.alertExpiryHours,
              lastCallAt: isoOrNull(m.alertLastCallAt),
          }),
    ...(MONITOR_KINDS[m.type].source === "page"
        ? { components: m.components.map((c) => c.name), degradedIsDown: m.degradedIsDown }
        : {}),
    lastCheck: m.last
        ? {
              at: iso(m.last.at),
              ok: m.last.ok,
              status: m.last.status,
              responseMs: timed(m) ? m.last.latencyMs : null,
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

export function createReadApi(queries: Queries, baseURL = "") {
    const run = <A>(effect: Effect.Effect<A, unknown>) => Effect.runPromise(effect);

    type PageRow = Parameters<Queries["publicPage"]>[0];
    const pageSummary = async (row: PageRow) => {
        const page = await run(queries.publicPage(row));
        return {
            slug: row.slug,
            title: page.title,
            description: page.description,
            theme: page.theme,
            ...page.look,
            emailUpdates: row.emailUpdates,
            subscribers: await run(queries.subscriberCount(row.id)),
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
                lastCheck: found.last
                    ? { ...monitorSummary(found).lastCheck, timing: found.last.timing }
                    : null,
                avgTiming: detail?.timing ?? null,
                avgTimingOf: detail?.avgTimingOf ?? null,
                ...(!isLocated(found)
                    ? {}
                    : {
                          locations: (detail?.locations ?? []).map((l) => ({
                              id: l.id,
                              name: l.name,
                              status: l.status,
                              lastCheck: l.last
                                  ? {
                                        at: iso(l.last.at),
                                        ok: l.last.ok,
                                        responseMs: l.last.latencyMs,
                                        error: l.last.error,
                                    }
                                  : null,
                          })),
                      }),
                badges: found.badgeToken
                    ? badgeUrls(baseURL, found.badgeToken, timed(found))
                    : null,
                recentChecks: found.heartbeats
                    .map((b) => ({
                        at: iso(b.at),
                        ok: b.ok,
                        responseMs: timed(found) ? b.latencyMs : null,
                        maintenance: b.maintenance,
                    }))
                    .reverse(),
                responseTimes: (timed(found) ? (detail?.series ?? []) : []).map((s) => ({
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
                    note: i.note,
                })),
            };
        },

        listLocations: async (orgId: string) => {
            const list = await run(queries.locations(orgId, Date.now()));
            return {
                locations: list.map((l) => ({
                    id: l.id,
                    name: l.name,
                    builtin: l.builtin,
                    status: l.status,
                    lastSeenAt: isoOrNull(l.lastSeenAt),
                    lastFailure: l.lastFailure && {
                        ...l.lastFailure,
                        at: iso(l.lastFailure.at),
                    },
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
                    note: i.note,
                })),
            };
        },

        listStatusPages: async (orgId: string) => {
            const pages = await run(queries.pageList(orgId));
            return { statusPages: await Promise.all(pages.map(pageSummary)) };
        },

        getStatusPage: async (orgId: string, slug: string) => {
            const page = await run(queries.pageOf(slug));
            if (page?.orgId !== orgId) throw new ApiError(404, "not_found", "No such status page");
            return pageSummary(page);
        },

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

export interface Caller {
    orgId: string;
    write: boolean;
    actor: string;
}

export const credentialOf = (request: Request): string | null => {
    const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "");
    return bearer?.[1] ?? request.headers.get("x-api-key")?.trim() ?? null;
};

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

export async function firstOrgOf(db: any, userId: string): Promise<string | null> {
    const [first] = await db
        .select({ orgId: member.organizationId })
        .from(member)
        .where(eq(member.userId, userId))
        .orderBy(asc(member.createdAt))
        .limit(1);
    return first?.orgId ?? null;
}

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
        if (path === "/locations") return jsonResponse(await api.listLocations(caller.orgId));
        if (path === "/status-pages") return jsonResponse(await api.listStatusPages(caller.orgId));
        return errorResponse(404, "not_found", "No such endpoint");
    } catch (cause) {
        if (cause instanceof ApiError)
            return errorResponse(cause.status, cause.code, cause.message);
        throw cause;
    }
}
