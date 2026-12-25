/** The people and agents that use the server under test. */
import { strict as assert } from "node:assert";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest();
const CALLBACK = "http://localhost:33418/callback";

export const json = (body: unknown, method = "POST", headers = {}): RequestInit => ({
    method,
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
});

/** One browser: it keeps its cookies. */
export function browser(origin: string) {
    const cookies = new Map<string, string>();
    const send = async (path: string, init: RequestInit = {}) => {
        const response = await fetch(new URL(path, origin), {
            redirect: "manual",
            ...init,
            headers: {
                origin,
                cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; "),
                ...(init.headers as Record<string, string>),
            },
        });
        for (const cookie of response.headers.getSetCookie()) {
            const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie)!;
            cookies.set(name!, value!);
        }
        return response;
    };
    const ok = async (path: string, init?: RequestInit): Promise<any> => {
        const response = await send(path, init);
        const text = await response.text();
        assert.ok(response.ok, `${path} answered ${response.status}: ${text}`);
        return text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : text;
    };
    const post = (path: string, body: unknown, method?: string, headers = {}) =>
        ok(path, json(body, method, headers));
    return {
        send,
        get: (path: string) => ok(path),
        post,
        form: (path: string, body: FormData | URLSearchParams) =>
            ok(path, { method: "POST", body }),
        /** An action or a resource of the app. */
        call: (name: string, body: unknown, method?: string) =>
            post(`/api/uptime/${name}`, body, method),
        email: async () => (await ok("/api/auth/get-session"))?.user?.email as string | undefined,
    };
}
export type Browser = ReturnType<typeof browser>;

/** What an agent gets from the MCP tool that lists the monitors. */
export async function monitorsByMcp(origin: string, headers: Record<string, string>) {
    const message = {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_monitors", arguments: {} },
    };
    const accept = "application/json, text/event-stream";
    const { result } = await browser(origin).post("/mcp", message, "POST", { accept, ...headers });
    return JSON.parse(result.content[0].text).monitors as { name: string }[];
}

/** An agent asks for access and `owner` says yes. Gives back its access token. */
export async function connectAgent(origin: string, owner: Browser): Promise<string> {
    const agent = browser(origin);
    const { client_id } = await agent.post("/api/auth/oauth2/register", {
        client_name: "smoke",
        redirect_uris: [CALLBACK],
        token_endpoint_auth_method: "none",
    });
    const verifier = randomBytes(32).toString("hex");
    const resource = `${origin}/mcp`;
    const query = new URLSearchParams({
        response_type: "code",
        client_id,
        redirect_uri: CALLBACK,
        scope: "monitors:read offline_access",
        code_challenge: sha256(verifier).toString("base64url"),
        code_challenge_method: "S256",
        resource,
        state: "smoke",
    });
    const asked = await owner.send(`/api/auth/oauth2/authorize?${query}`);
    const consent = new URL(asked.headers.get("location")!, origin);
    assert.equal(consent.pathname, "/oauth/consent");
    const { url } = await owner.post("/api/auth/oauth2/consent", {
        accept: true,
        oauth_query: consent.search.slice(1),
    });
    const token = await agent.form(
        "/api/auth/oauth2/token",
        new URLSearchParams({
            grant_type: "authorization_code",
            code: new URL(url).searchParams.get("code")!,
            redirect_uri: CALLBACK,
            client_id,
            code_verifier: verifier,
            resource,
        }),
    );
    return token.access_token;
}

/** The part of CBOR that a passkey needs: small whole numbers, texts, bytes and maps. */
function cbor(value: number | string | Buffer | Map<number | string, any>): Buffer {
    const head = (kind: number, n: number) =>
        n < 24 ? Buffer.from([(kind << 5) | n]) : Buffer.from([(kind << 5) | 24, n]);
    if (typeof value === "number") return value < 0 ? head(1, -1 - value) : head(0, value);
    if (typeof value === "string")
        return Buffer.concat([head(3, value.length), Buffer.from(value)]);
    if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
    return Buffer.concat([head(5, value.size), ...[...value].flat().map(cbor)]);
}

/** A device that adds a passkey to the account of `owner`, then signs in with it in a new browser. */
export async function signInWithPasskey(origin: string, owner: Browser): Promise<Browser> {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const point = publicKey.export({ format: "jwk" });
    const id = randomBytes(16);
    const site = sha256(new URL(origin).hostname);
    const client = (type: string, challenge: string) =>
        Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
    const credential = (response: Record<string, Buffer>) => ({
        id: id.toString("base64url"),
        rawId: id.toString("base64url"),
        type: "public-key",
        clientExtensionResults: {},
        response: Object.fromEntries(
            Object.entries(response).map(([name, data]) => [name, data.toString("base64url")]),
        ),
    });

    const adding = await owner.get("/api/auth/passkey/generate-register-options");
    const key = new Map<number, number | Buffer>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(point.x!, "base64url")],
        [-3, Buffer.from(point.y!, "base64url")],
    ]);
    const PRESENT_VERIFIED_AND_NEW = 0x45;
    const made = Buffer.concat([
        site,
        Buffer.from([PRESENT_VERIFIED_AND_NEW, 0, 0, 0, 0]),
        Buffer.alloc(16),
        Buffer.from([0, id.length]),
        id,
        cbor(key),
    ]);
    await owner.post("/api/auth/passkey/verify-registration", {
        name: "smoke",
        response: credential({
            clientDataJSON: client("webauthn.create", adding.challenge),
            attestationObject: cbor(
                new Map<string, any>([
                    ["fmt", "none"],
                    ["attStmt", new Map()],
                    ["authData", made],
                ]),
            ),
        }),
    });

    const visitor = browser(origin);
    const asking = await visitor.get("/api/auth/passkey/generate-authenticate-options");
    const PRESENT_AND_VERIFIED = 0x05;
    const authenticatorData = Buffer.concat([
        site,
        Buffer.from([PRESENT_AND_VERIFIED, 0, 0, 0, 1]),
    ]);
    const clientDataJSON = client("webauthn.get", asking.challenge);
    const signature = sign(
        "sha256",
        Buffer.concat([authenticatorData, sha256(clientDataJSON)]),
        privateKey,
    );
    await visitor.post("/api/auth/passkey/verify-authentication", {
        response: credential({ clientDataJSON, authenticatorData, signature }),
    });
    return visitor;
}

/** Signs in with the OpenID provider at `issuer`, which this script reaches at `reachable`. */
export async function signInWithProvider(origin: string, issuer: string, reachable: string) {
    const visitor = browser(origin);
    const { url } = await visitor.post("/api/auth/sign-in/social", {
        provider: "oidc",
        callbackURL: "/",
        errorCallbackURL: "/signin",
    });
    const answered = await fetch(url.replace(issuer, reachable), { redirect: "manual" });
    await visitor.send(answered.headers.get("location")!);
    return visitor;
}
