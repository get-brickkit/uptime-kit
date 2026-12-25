import { requireMcpAuth } from "@better-auth/mcp";
import { and, eq } from "drizzle-orm";
import {
    ApiError,
    authenticateKey,
    credentialOf,
    errorResponse,
    firstOrgOf,
    readRoute,
    type Caller,
    type ReadApi,
} from "./api";
import { MCP_SCOPE, MCP_WRITE_SCOPE, mcpResource, type Auth } from "./auth";
import { oauthConsent } from "./auth-schema";
import { mcpCallers } from "./services/uptime/actor";

const consented = async (
    db: any,
    claims: { sub?: unknown; client_id?: unknown; iat?: unknown },
) => {
    const [consent] = await db
        .select({ at: oauthConsent.createdAt })
        .from(oauthConsent)
        .where(
            and(
                eq(oauthConsent.userId, String(claims.sub)),
                eq(oauthConsent.clientId, String(claims.client_id)),
            ),
        )
        .limit(1);
    return consent !== undefined && Math.floor(consent.at.getTime() / 1000) <= Number(claims.iat);
};

const KEY_PREFIX = "uk_";
const refuse = (cause: unknown) => {
    if (cause instanceof ApiError)
        return errorResponse(
            cause.status,
            cause.code,
            cause.message,
            cause.status === 401 ? { "www-authenticate": 'Bearer realm="wakebird"' } : undefined,
        );
    throw cause;
};

export function createApiRoutes({
    auth,
    db,
    api,
    mcp: handleMcp,
    baseURL,
}: {
    auth: Auth;
    db: unknown;
    api: ReadApi;
    mcp: (request: Request) => Promise<Response>;
    baseURL: string;
}) {
    const MAX_BODY_BYTES = 2 * 1024 * 1024;
    const serveMcp = async (request: Request, caller: Caller): Promise<Response> => {
        const text = request.method === "POST" ? await request.text() : "";
        if (text.length > MAX_BODY_BYTES)
            return errorResponse(413, "too_large", "The request is too large");
        const forward =
            request.method === "POST"
                ? new Request(request.url, { method: "POST", headers: request.headers, body: text })
                : request;
        mcpCallers.set(forward, {
            user: { id: caller.actor, write: caller.write },
            org: { id: caller.orgId, role: "member" },
        });
        return handleMcp(forward);
    };
    const rest = async (request: Request): Promise<Response> => {
        try {
            const key = credentialOf(request);
            if (!key)
                throw new ApiError(
                    401,
                    "unauthorized",
                    "Send an API key as a bearer token or x-api-key",
                );
            return await readRoute(api, await authenticateKey(auth, key), request);
        } catch (cause) {
            return refuse(cause);
        }
    };

    const withToken = requireMcpAuth(
        auth,
        async (request, claims) => {
            // The token is signed and read without the database. It ends with the consent that it was made for.
            if (!(await consented(db, claims)))
                return errorResponse(401, "unauthorized", "Connect this agent again", {
                    "www-authenticate": 'Bearer realm="wakebird", error="invalid_token"',
                });
            const orgId = typeof claims.sub === "string" ? await firstOrgOf(db, claims.sub) : null;
            const scopes = String(claims.scope ?? "").split(" ");
            return orgId
                ? serveMcp(request, {
                      orgId,
                      write: scopes.includes(MCP_WRITE_SCOPE),
                      actor: String(claims.sub),
                  })
                : errorResponse(403, "forbidden", "This account has no team");
        },
        { resource: mcpResource(baseURL), requiredScopes: [MCP_SCOPE] },
    );

    const mcp = async (request: Request): Promise<Response> => {
        const key = credentialOf(request);
        if (!key?.startsWith(KEY_PREFIX)) return withToken(request);
        try {
            return await serveMcp(request, await authenticateKey(auth, key));
        } catch (cause) {
            return refuse(cause);
        }
    };

    return { rest, mcp };
}
