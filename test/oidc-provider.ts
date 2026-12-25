/**
 * A small OpenID provider for tests and for trying sign-in by hand: discovery, authorize, a token endpoint with a
 * signed ID token, JWKS and userinfo. It signs in whoever `person` says, at once, and checks what a client sends.
 *
 * By hand: `bun test/oidc-provider.ts 4847`, then OIDC_ISSUER=http://127.0.0.1:4847, client id and secret below.
 * `/as?email=…&email_verified=false&sub=…` changes who is signed in.
 */
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

export const CLIENT_ID = "wakebird";
export const CLIENT_SECRET = "a-test-client-secret";

const b64 = (data: string | Buffer) => Buffer.from(data).toString("base64url");

/** Another `host` than this machine is for a client in a container. */
export function oidcProvider(port = 0, host = "127.0.0.1") {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const state = {
        /** The claims of the person who signs in next. A claim set to undefined is left out. */
        person: {
            sub: "u1",
            email: "ada@example.com",
            email_verified: true,
            name: "Ada",
        } as Record<string, unknown>,
        /** Claims that override what a correct ID token would say. */
        forge: {} as Record<string, unknown>,
        idToken: true,
        /** Paths that take the request and never answer. */
        silent: [] as string[],
        /** How long the token endpoint takes. */
        slow: 0,
        /** Every authorization request, as its query. */
        asked: [] as URLSearchParams[],
    };
    const codes = new Map<string, URLSearchParams>();

    const server = Bun.serve({
        port,
        hostname: host === "127.0.0.1" ? host : undefined,
        idleTimeout: 0,
        async fetch(request): Promise<Response> {
            const url = new URL(request.url);
            const issuer = `http://${host}:${server.port}`;
            if (state.silent.includes(url.pathname)) return new Promise(() => {});
            if (url.pathname === "/.well-known/openid-configuration")
                return Response.json({
                    issuer,
                    authorization_endpoint: `${issuer}/authorize`,
                    token_endpoint: `${issuer}/token`,
                    userinfo_endpoint: `${issuer}/userinfo`,
                    jwks_uri: `${issuer}/jwks`,
                    id_token_signing_alg_values_supported: ["RS256"],
                });
            if (url.pathname === "/jwks")
                return Response.json({
                    keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256" }],
                });
            if (url.pathname === "/as") {
                for (const [key, value] of url.searchParams)
                    state.person[key] =
                        value === "true" ? true : value === "false" ? false : value || undefined;
                return Response.json(state.person);
            }
            if (url.pathname === "/authorize") {
                const query = url.searchParams;
                state.asked.push(query);
                if (query.get("client_id") !== CLIENT_ID)
                    return new Response("unknown client", { status: 400 });
                const code = randomBytes(16).toString("hex");
                codes.set(code, query);
                const back = new URL(query.get("redirect_uri")!);
                back.searchParams.set("code", code);
                back.searchParams.set("state", query.get("state") ?? "");
                return Response.redirect(back.href, 302);
            }
            if (url.pathname === "/token") {
                if (state.slow) await Bun.sleep(state.slow);
                const body = new URLSearchParams(await request.text());
                const code = body.get("code") ?? "";
                const asked = codes.get(code);
                codes.delete(code);
                const basic = Buffer.from(
                    request.headers.get("authorization")?.replace(/^Basic /, "") ?? "",
                    "base64",
                ).toString();
                const secret = body.get("client_secret") ?? basic.split(":")[1];
                const verifier = createHash("sha256")
                    .update(body.get("code_verifier") ?? "")
                    .digest("base64url");
                if (
                    !asked ||
                    secret !== CLIENT_SECRET ||
                    asked.get("code_challenge") !== verifier ||
                    asked.get("redirect_uri") !== body.get("redirect_uri")
                )
                    return Response.json({ error: "invalid_grant" }, { status: 400 });
                const now = Math.floor(Date.now() / 1000);
                const head = b64(JSON.stringify({ alg: "RS256", kid: "k1", typ: "JWT" }));
                const claims = b64(
                    JSON.stringify({
                        iss: issuer,
                        aud: CLIENT_ID,
                        iat: now,
                        exp: now + 300,
                        nonce: asked.get("nonce") ?? undefined,
                        ...state.person,
                        ...state.forge,
                    }),
                );
                const signature = b64(
                    sign("RSA-SHA256", Buffer.from(`${head}.${claims}`), privateKey),
                );
                return Response.json({
                    access_token: "access",
                    token_type: "Bearer",
                    expires_in: 300,
                    ...(state.idToken ? { id_token: `${head}.${claims}.${signature}` } : {}),
                });
            }
            if (url.pathname === "/userinfo") return Response.json(state.person);
            return new Response("not found", { status: 404 });
        },
    });
    return { state, url: `http://${host}:${server.port}`, server };
}

if (import.meta.main) {
    const made = oidcProvider(Number(process.argv[2] ?? 4847));
    console.log(`OpenID provider on ${made.url} (client ${CLIENT_ID}, secret ${CLIENT_SECRET})`);
}
