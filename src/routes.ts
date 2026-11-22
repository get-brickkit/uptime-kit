import { requireMcpAuth } from "@better-auth/mcp";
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
import { mcpCallers } from "./create-app";

const KEY_PREFIX = "uk_";
const refuse = (cause: unknown) => {
    if (cause instanceof ApiError)
        return errorResponse(
            cause.status,
            cause.code,
            cause.message,
            cause.status === 401 ? { "www-authenticate": 'Bearer realm="uptime-kit"' } : undefined,
        );
    throw cause;
};

/** The two ways in from outside the page: the REST read API and the MCP endpoint. Both answer for one organization. */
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
    /** Brick's MCP handler, run in the app's runtime. */
    mcp: (request: Request) => Promise<Response>;
    baseURL: string;
}) {
    // Room for `import_config`, which carries a whole backup or config file as text.
    const MAX_BODY_BYTES = 2 * 1024 * 1024;
    /** Brick's MCP handler for an authenticated caller. The body is read here so its size is capped first. */
    const serveMcp = async (request: Request, caller: Caller): Promise<Response> => {
        const text = request.method === "POST" ? await request.text() : "";
        if (text.length > MAX_BODY_BYTES)
            return errorResponse(413, "too_large", "The request is too large");
        const forward =
            request.method === "POST"
                ? new Request(request.url, { method: "POST", headers: request.headers, body: text })
                : request;
        // The service's middleware reads the caller back off this exact request. Role "member": the key or token decides what it may do.
        mcpCallers.set(forward, {
            user: { id: caller.actor, write: caller.write },
            org: { id: caller.orgId, role: "member" },
        });
        return handleMcp(forward);
    };
    /** `/api/v1/*`: an API key, as a bearer token or `x-api-key`. */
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

    // An OAuth access token from the MCP plugin: the person it was issued to, in their first team.
    const withToken = requireMcpAuth(
        auth,
        async (request, claims) => {
            const orgId = typeof claims.sub === "string" ? await firstOrgOf(db, claims.sub) : null;
            // The token's scope is a space separated string.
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

    /** `/mcp`: an API key (`uk_...`) or an OAuth access token. Without either, the 401 tells an MCP client where to sign in. */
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
