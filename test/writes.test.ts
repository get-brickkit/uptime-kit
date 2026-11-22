import { describe, expect, it } from "bun:test";
import { hasDatabase } from "./db";
import { expectStatus, open as openApp, type Account } from "./helpers";
import { channels } from "../src/schema";
import { monitorFields, slugOf } from "../src/writes";

/** A small pool: closing an app leaves its connections to the database idle, and a whole run has a limited number of them. */
const open = (options: Parameters<typeof openApp>[0] = {}) =>
    openApp({ maxConnections: 1, ...options });
type Opened = Awaited<ReturnType<typeof open>>;

/** A key made the way the settings page makes it: through the `createApiKey` action. */
const makeKey = (who: Account, access: "read" | "write", extra: Record<string, unknown> = {}) =>
    who.call<{ id: string; key: string }>("/api/uptime/create-api-key", {
        name: "agent",
        access,
        ...extra,
    });

const rpc = async (x: Opened, key: string, name: string, args: Record<string, unknown> = {}) => {
    const response = await x.send(
        "/mcp",
        "POST",
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
        { accept: "application/json, text/event-stream", "x-api-key": key },
    );
    return (await response.json()) as any;
};
/** A tool call that must have run: its answer parsed. */
const tool = async (x: Opened, key: string, name: string, args: Record<string, unknown> = {}) => {
    const json = await rpc(x, key, name, args);
    const text = json.result.content[0].text as string;
    return {
        isError: json.result.isError === true,
        text,
        data: json.result.isError ? null : JSON.parse(text),
    };
};

describe("monitorFields", () => {
    it("tells http, tcp and bare hosts apart, and refuses what it cannot read", () => {
        expect(monitorFields({ url: "https://example.com/health" })).toMatchObject({
            type: "http",
            url: "https://example.com/health",
            name: "example.com",
        });
        expect(monitorFields({ url: "db.example.com:5432" })).toMatchObject({
            type: "tcp",
            host: "db.example.com",
            port: 5432,
            url: "",
            name: "db.example.com:5432",
        });
        expect(monitorFields({ url: "tcp://db.example.com:5432", name: "db" })).toMatchObject({
            type: "tcp",
            name: "db",
        });
        expect(monitorFields({ url: "example.com", retries: 2 })).toMatchObject({
            type: "http",
            url: "https://example.com",
            retries: 2,
        });
        for (const bad of ["ftp://example.com", "not a url", "localhost"])
            expect(() => monitorFields({ url: bad })).toThrow();
    });

    it("derives a status page address from its title", () => {
        expect(slugOf("Acme  Status & Co.")).toBe("acme-status-co");
        expect(slugOf("!!!")).toBe("status");
    });
});

describe.skipIf(!hasDatabase)("MCP write tools", () => {
    it("gives read-only keys no writes, and only owners and admins write keys", async () => {
        const x = await open();
        {
            const a = await x.signUp("a@example.com");
            const read = (await makeKey(a, "read")).key;
            const refused = await tool(x, read, "create_monitors", {
                monitors: [{ url: "https://a.test/" }],
            });
            expect(refused.isError).toBe(true);
            expect(refused.text).toContain("read-only");
            for (const [name, args] of [
                ["setup_monitoring", { urls: ["https://a.test/"] }],
                ["create_channel", { kind: "email", target: "ops@example.com" }],
                ["delete_monitor", { id: "x" }],
                ["create_status_page", { title: "T" }],
            ] as const)
                expect((await tool(x, read, name, args)).isError).toBe(true);
            expect(await x.rows((await import("../src/schema")).monitors)).toHaveLength(0);
            // Reading still works with it.
            expect((await tool(x, read, "list_channels")).data).toEqual({ channels: [] });
            // A key made through Better Auth's own route is read-only whatever the page asked for.
            const viaAuth = await a.call<{ key: string }>("/api/auth/api-key/create", {
                name: "plain",
                organizationId: a.orgId,
            });
            expect(
                (
                    await tool(x, viaAuth.key, "create_monitors", {
                        monitors: [{ url: "https://a.test/" }],
                    })
                ).isError,
            ).toBe(true);
        }
        {
            const owner = await x.signUp("ownerx@example.com");
            const member = await x.signUp("memberx@example.com");
            const sent = await owner.call<{ id: string }>("/api/auth/organization/invite-member", {
                email: member.email,
                role: "member",
                organizationId: owner.orgId,
            });
            await expectStatus(
                await member.raw("/api/auth/organization/accept-invitation", {
                    invitationId: sent.id,
                }),
                200,
            );
            // The member's session now works in the owner's team (the newest membership is not its first, so it stays in its own): ask for the owner's through the action.
            const key = await makeKey(owner, "write", { expiresInDays: 30 });
            expect(key.key).toStartWith("uk_");
            const list = await owner.call<{ apiKeys: any[] }>(
                `/api/auth/api-key/list?organizationId=${owner.orgId}`,
            );
            expect(list.apiKeys[0].permissions).toEqual({ monitors: ["read", "write"] });
            expect(list.apiKeys[0].expiresAt).not.toBeNull();
            // The browser still cannot set permissions itself.
            await expectStatus(
                await owner.raw("/api/auth/api-key/create", {
                    name: "x",
                    organizationId: owner.orgId,
                    permissions: { monitors: ["read", "write"] },
                }),
                400,
            );
            await expectStatus(
                await x.send("/api/uptime/create-api-key", "POST", { name: "k", access: "write" }),
                401,
            );
            await expectStatus(
                await owner.raw("/api/uptime/create-api-key", { name: "k", access: "admin" }),
                400,
            );
        }
    });

    it("creates monitors in bulk, each on its own: one bad address does not fail the batch", async () => {
        const x = await open();
        const a = await x.signUp("a@example.com");
        const key = (await makeKey(a, "write")).key;
        const { data } = await tool(x, key, "create_monitors", {
            monitors: [
                { url: "https://one.test/" },
                { url: "nonsense here" },
                { url: "db.test:5432", name: "database", retries: 3 },
                { url: "https://short.test/", intervalSec: 20 },
                { url: "https://two.test/", name: "Two" },
            ],
        });
        expect(data.results.map((r: any) => r.ok)).toEqual([true, false, true, true, true]);
        expect(data.results[1].error).toContain("Cannot tell");
        expect(data.results[2]).toMatchObject({ name: "database", type: "tcp" });
        const list = await tool(x, key, "list_monitors");
        expect(list.data.monitors.map((m: any) => m.name).sort()).toEqual([
            "Two",
            "database",
            "one.test",
            "short.test",
        ]);
    });

    it("creates as many as asked, with no cap, and refuses private targets", async () => {
        const x = await open();
        const a = await x.signUp("a@example.com");
        const key = (await makeKey(a, "write")).key;
        const { data } = await tool(x, key, "create_monitors", {
            monitors: [
                { url: "https://1.test/" },
                { url: "https://2.test/" },
                { url: "https://3.test/" },
            ],
        });
        expect(data.results.map((r: any) => r.ok)).toEqual([true, true, true]);
        const channel = await tool(x, key, "create_channel", {
            kind: "email",
            target: "ops@example.com",
        });
        expect(channel.data.ok).toBe(true);
        expect(
            (await tool(x, key, "create_channel", { kind: "email", target: "b@example.com" }))
                .isError,
        ).toBe(false);
        expect(
            (await tool(x, key, "create_channel", { kind: "email", target: "not an address" }))
                .isError,
        ).toBe(true);

        // A real network: loopback is refused as a target.
        const strict = await open({ net: undefined });
        const b = await strict.signUp("b@example.com");
        const bKey = (await makeKey(b, "write")).key;
        const refused = await tool(strict, bKey, "create_monitors", {
            monitors: [{ url: "http://127.0.0.1:8080/" }],
        });
        expect(refused.data.results[0].ok).toBe(false);
    });

    it("updates, pauses, checks and deletes monitors, and an organization cannot touch another's", async () => {
        const x = await open();
        const a = await x.signUp("a@example.com");
        const b = await x.signUp("b@example.com");
        const keyA = (await makeKey(a, "write")).key;
        const keyB = (await makeKey(b, "write")).key;
        const mine = await x.addMonitor(a, { name: "a-site" });
        const theirs = await x.addMonitor(b, { name: "b-site" });

        expect(
            (await tool(x, keyA, "update_monitor", { id: mine.id, name: "renamed", retries: 3 }))
                .data.ok,
        ).toBe(true);
        expect((await tool(x, keyA, "pause_monitor", { id: mine.id })).data.paused).toBe(true);
        let listed = (await tool(x, keyA, "list_monitors")).data.monitors[0];
        expect(listed).toMatchObject({ name: "renamed", paused: true });
        await tool(x, keyA, "pause_monitor", { id: mine.id, paused: false });
        const checked = await tool(x, keyA, "check_monitor_now", { id: mine.id });
        expect(checked.data).toMatchObject({ ok: true, status: 200 });
        // A bad update is refused by the same hook as the page's.
        expect(
            (await tool(x, keyA, "update_monitor", { id: mine.id, intervalSec: 10 })).isError,
        ).toBe(true);

        // Organization A's key meets B's monitor as a missing one, for every write.
        for (const [name, args] of [
            ["update_monitor", { id: theirs.id, name: "pwned" }],
            ["pause_monitor", { id: theirs.id }],
            ["delete_monitor", { id: theirs.id }],
            ["check_monitor_now", { id: theirs.id }],
        ] as const) {
            const refused = await tool(x, keyA, name, args);
            // The CRUD updates and deletes of a missing row may answer ok; what matters is that B's row is untouched.
            if (refused.isError) expect(refused.text).toMatch(/No such|not found/i);
        }
        const bList = (await tool(x, keyB, "list_monitors")).data.monitors;
        expect(bList.map((m: any) => ({ name: m.name, paused: m.paused }))).toEqual([
            { name: "b-site", paused: false },
        ]);
        // And A cannot attach B's channel.
        const bChannel = await tool(x, keyB, "create_channel", {
            kind: "email",
            target: "b@example.com",
        });
        const attach = await tool(x, keyA, "update_monitor", {
            id: mine.id,
            channelIds: [bChannel.data.id],
        });
        expect(attach.isError).toBe(true);
        expect(attach.text).toContain("Unknown notification channel");

        expect((await tool(x, keyA, "delete_monitor", { id: mine.id })).data.ok).toBe(true);
        expect((await tool(x, keyA, "list_monitors")).data.monitors).toEqual([]);
    });

    it("manages channels and status pages, posts updates, and sets everything up in one call", async () => {
        const x = await open();
        {
            const a = await x.signUp("a@example.com");
            const key = (await makeKey(a, "write")).key;
            const m = (
                await tool(x, key, "create_monitors", { monitors: [{ url: "https://one.test/" }] })
            ).data.results[0];
            const channel = (
                await tool(x, key, "create_channel", {
                    kind: "slack",
                    target: "https://hooks.test/services/T0/B0/SECRET",
                })
            ).data;
            const listed = (await tool(x, key, "list_channels")).data.channels;
            expect(listed).toHaveLength(1);
            expect(JSON.stringify(listed)).not.toContain("SECRET");
            expect((await tool(x, key, "test_channel", { id: channel.id })).data.ok).toBe(true);
            expect(x.notifier.sent.at(-1)).toMatchObject({ kind: "slack" });

            const page = (
                await tool(x, key, "create_status_page", {
                    title: "Acme Status",
                    monitorIds: [m.id],
                })
            ).data;
            expect(page).toMatchObject({
                ok: true,
                slug: "acme-status",
                url: "http://localhost:5179/status/acme-status",
            });
            // The address is global: a second page with the same title gets a suffix, an explicit one is refused.
            const b = await x.signUp("b@example.com");
            const keyB = (await makeKey(b, "write")).key;
            const other = (await tool(x, keyB, "create_status_page", { title: "Acme Status" }))
                .data;
            expect(other.slug).toStartWith("acme-status-");
            expect(
                (await tool(x, keyB, "create_status_page", { title: "x", slug: "acme-status" }))
                    .isError,
            ).toBe(true);
            // A page cannot show another organization's monitor, nor can B edit A's page.
            expect(
                (
                    await tool(x, keyB, "update_status_page", {
                        slug: "acme-status",
                        title: "mine now",
                    })
                ).isError,
            ).toBe(true);
            expect(
                (
                    await tool(x, keyB, "update_status_page", {
                        slug: other.slug,
                        monitorIds: [m.id],
                    })
                ).isError,
            ).toBe(true);

            await tool(x, key, "update_status_page", {
                slug: "acme-status",
                title: "Acme",
                description: "All of it",
            });
            const shown = (await tool(x, key, "get_status_page", { slug: "acme-status" })).data;
            expect(shown).toMatchObject({ title: "Acme", description: "All of it" });
            expect(shown.groups[0]).toMatchObject({
                name: "Services",
                monitors: [{ name: "one.test" }],
            });
            await tool(x, key, "post_status_update", {
                slug: "acme-status",
                title: "Degraded",
                severity: "minor",
            });
            expect(
                (await tool(x, key, "get_status_page", { slug: "acme-status" })).data.posts[0],
            ).toMatchObject({
                title: "Degraded",
                severity: "minor",
                resolved: false,
            });
            expect(
                (await tool(x, keyB, "post_status_update", { slug: "acme-status", title: "no" }))
                    .isError,
            ).toBe(true);

            expect((await tool(x, key, "delete_channel", { id: channel.id })).data.ok).toBe(true);
            expect((await tool(x, key, "list_channels")).data.channels).toEqual([]);
        }
        {
            const a = await x.signUp("ax@example.com");
            const key = (await makeKey(a, "write")).key;
            const input = {
                urls: ["https://one.test/", "two.test", "db.test:5432", "???"],
                alert: {
                    slack: "https://hooks.test/services/T0/B0/SECRET",
                    email: "opsx@example.com",
                },
                statusPage: { title: "Our Services" },
            };
            const first = (await tool(x, key, "setup_monitoring", input)).data;
            expect(first.channels.map((c: any) => c.kind)).toEqual(["slack", "email"]);
            expect(first.monitors.map((m: any) => m.ok)).toEqual([true, true, true, false]);
            expect(first.statusPage).toMatchObject({ ok: true, slug: "our-services" });
            const mine = (all: any[]) => all.filter((r) => r.orgId === a.orgId);
            const rows = mine(await x.rows(channels));
            expect(rows).toHaveLength(2);
            const monitorRows = await tool(x, key, "list_monitors");
            expect(monitorRows.data.monitors).toHaveLength(3);
            // Every monitor alerts both channels.
            const db = (await import("../src/schema")).monitors;
            for (const row of mine(await x.rows(db)))
                expect(new Set(row.channelIds)).toEqual(new Set(rows.map((r: any) => r.id)));

            const second = (
                await tool(x, key, "setup_monitoring", { ...input, statusPage: undefined })
            ).data;
            expect(second.channels.every((c: any) => c.reused)).toBe(true);
            expect(second.monitors.filter((m: any) => m.ok).every((m: any) => m.reused)).toBe(true);
            expect(mine(await x.rows(channels))).toHaveLength(2);
            expect((await tool(x, key, "list_monitors")).data.monitors).toHaveLength(3);
            const page = (await tool(x, key, "get_status_page", { slug: "our-services" })).data;
            expect(page.groups[0].monitors).toHaveLength(3);
        }
    });

    it("makes channels of every kind from their settings, never shows a secret, and signs a webhook on request", async () => {
        const x = await open();
        const a = await x.signUp("a@example.com");
        const key = (await makeKey(a, "write")).key;
        const ntfy = (
            await tool(x, key, "create_channel", {
                kind: "ntfy",
                config: { topic: "alerts", token: "tk_SECRETTOKEN9999" },
                sendOnRecovery: false,
            })
        ).data;
        expect(ntfy.ok).toBe(true);
        const hook = (
            await tool(x, key, "create_channel", {
                kind: "webhook",
                target: "https://w.test/hook/URLSECRET",
                sign: true,
            })
        ).data;
        expect(hook.signingSecret).toMatch(/^whsec_/);
        expect(
            (await tool(x, key, "create_channel", { kind: "telegram", target: "token" })).text,
        ).toContain("needs its settings in config");
        const listed = await tool(x, key, "list_channels");
        const text = JSON.stringify(listed.data);
        for (const leak of ["SECRETTOKEN", "URLSECRET", hook.signingSecret])
            expect(text).not.toContain(leak);
        expect(listed.data.channels).toEqual(
            expect.arrayContaining([
                {
                    id: ntfy.id,
                    name: "Ntfy",
                    kind: "ntfy",
                    config: {
                        server: "https://ntfy.sh",
                        topic: "alerts",
                        token: "…9999",
                        priority: "3",
                    },
                    sendOnRecovery: false,
                },
            ]),
        );
        // Settings by kind in one call, and the same settings are the same channel.
        const alert = {
            pagerduty: "RK-123456",
            ntfy: { topic: "alerts", token: "tk_SECRETTOKEN9999" },
        };
        const first = (
            await tool(x, key, "setup_monitoring", { urls: ["https://one.test/"], alert })
        ).data;
        expect(first.channels.map((c: any) => [c.kind, c.ok, c.reused])).toEqual([
            ["pagerduty", true, false],
            ["ntfy", true, true],
        ]);
    });
});

describe.skipIf(!hasDatabase)("an HTTP request cannot act as an agent", () => {
    it("gives nothing to a request from outside, whatever it sends", async () => {
        const x = await open();
        const a = await x.signUp("a@example.com");
        await x.addMonitor(a, { name: "a-site" });
        const org = a.orgId;
        const forged = (secret?: string) => ({
            ...(secret === undefined ? {} : { "x-uptime-internal": secret }),
            "x-uptime-org": org,
            "x-uptime-actor": "someone",
        });
        for (const headers of [forged(), forged("guess"), forged(""), forged("x".repeat(64))]) {
            await expectStatus(
                await x.send("/api/uptime/overview", "GET", undefined, headers),
                401,
            );
            await expectStatus(await x.send("/api/uptime/monitor/query", "POST", {}, headers), 401);
            await expectStatus(
                await x.send(
                    "/api/uptime/monitor",
                    "POST",
                    { name: "evil", url: "https://evil.test/" },
                    headers,
                ),
                401,
            );
        }
        // A signed-in person sending the headers gets their own organization, not the one named.
        const b = await x.signUp("b@example.com");
        const response = await b.raw("/api/uptime/overview");
        expect((await response.json()).monitors).toEqual([]);
        const spoof = await x.send("/api/uptime/overview", "GET", undefined, {
            cookie: b.cookie,
            ...forged("guess"),
        });
        expect((await spoof.json()).monitors).toEqual([]);
    });
});

/** The OAuth dance of an MCP client, up to its access token, for the scopes it asks. */
async function accessToken(x: Opened, user: Account, scope: string, ip: number) {
    const redirect = "http://localhost:33418/callback";
    const registered = await (
        await x.send(
            "/api/auth/oauth2/register",
            "POST",
            {
                client_name: "Test agent",
                redirect_uris: [redirect],
                token_endpoint_auth_method: "none",
                scope,
            },
            { "x-forwarded-for": `203.0.113.${ip}` },
        )
    ).json();
    const verifier = "v".repeat(64);
    const query = new URLSearchParams({
        response_type: "code",
        client_id: registered.client_id,
        redirect_uri: redirect,
        scope,
        code_challenge: new Bun.CryptoHasher("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
        resource: "http://localhost:5179/mcp",
        state: "s",
    });
    const login = new URL(
        (await x.send(`/api/auth/oauth2/authorize?${query}`, "GET")).headers.get("location")!,
        "http://localhost:5179",
    );
    const signIn = await x.send(
        "/api/auth/sign-in/email",
        "POST",
        {
            email: user.email,
            password: "correct horse battery",
            oauth_query: login.search.slice(1),
        },
        { "x-forwarded-for": `203.0.113.${ip + 1}` },
    );
    const cookie = signIn.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; ");
    const consentUrl = new URL((await signIn.json()).url, "http://localhost:5179");
    const consent = await x.send(
        "/api/auth/oauth2/consent",
        "POST",
        { accept: true, oauth_query: consentUrl.search.slice(1) },
        { cookie },
    );
    const back = new URL((await consent.json()).url);
    const exchange = await x.app.handle(
        new Request("http://localhost/api/auth/oauth2/token", {
            method: "POST",
            headers: {
                "content-type": "application/x-www-form-urlencoded",
                origin: "http://localhost:5179",
            },
            body: new URLSearchParams({
                grant_type: "authorization_code",
                code: back.searchParams.get("code")!,
                redirect_uri: redirect,
                client_id: registered.client_id,
                code_verifier: verifier,
                resource: "http://localhost:5179/mcp",
            }),
        }),
    );
    return (await exchange.json()).access_token as string;
}

describe.skipIf(!hasDatabase)("MCP writes over OAuth", () => {
    it("lets only a token with the monitors:write scope change anything", async () => {
        const x = await open();
        const user = await x.signUp("oauth@example.com");
        const call = async (token: string) =>
            (
                await (
                    await x.send(
                        "/mcp",
                        "POST",
                        {
                            jsonrpc: "2.0",
                            id: 1,
                            method: "tools/call",
                            params: {
                                name: "create_monitors",
                                arguments: { monitors: [{ url: "https://oauth.test/" }] },
                            },
                        },
                        {
                            accept: "application/json, text/event-stream",
                            authorization: `Bearer ${token}`,
                        },
                    )
                ).json()
            ).result;
        const reader = await accessToken(x, user, "monitors:read", 30);
        const refused = await call(reader);
        expect(refused.isError).toBe(true);
        expect(refused.content[0].text).toContain("monitors:write");
        expect(await x.rows((await import("../src/schema")).monitors)).toHaveLength(0);

        const writer = await accessToken(x, user, "monitors:read monitors:write", 40);
        const done = await call(writer);
        expect(done.isError).toBeUndefined();
        expect(JSON.parse(done.content[0].text).results[0]).toMatchObject({
            ok: true,
            name: "oauth.test",
        });
    });
});

describe("monitorFields for the other types", () => {
    it("infers ping from ping:// and a websocket from ws://, and needs the type said for dns and push", () => {
        expect(monitorFields({ url: "ping://db.example.com" })).toMatchObject({
            type: "ping",
            host: "db.example.com",
            name: "db.example.com",
        });
        expect(monitorFields({ url: "db.example.com", type: "ping" })).toMatchObject({
            type: "ping",
            host: "db.example.com",
        });
        expect(monitorFields({ url: "example.com", type: "dns", dnsType: "MX" })).toMatchObject({
            type: "dns",
            host: "example.com",
            dnsType: "MX",
        });
        expect(monitorFields({ url: "wss://example.com/socket" })).toMatchObject({
            type: "websocket",
            url: "wss://example.com/socket",
            name: "example.com",
        });
        expect(monitorFields({ type: "push", name: "backup" })).toEqual({
            name: "backup",
            type: "push",
        });
        // A bare host name stays an https monitor: push and dns are only ever explicit.
        expect(monitorFields({ url: "example.com" })).toMatchObject({ type: "http" });
        expect(() => monitorFields({ url: "https://example.com", type: "websocket" })).toThrow();
        expect(() => monitorFields({ type: "http" })).toThrow();
    });
});

describe.skipIf(!hasDatabase)("MCP monitors of the new types", () => {
    it("creates ping, dns, websocket and push monitors with the new options, and returns the push address", async () => {
        const x = await open();
        const a = await x.signUp("a@example.com");
        const key = (await makeKey(a, "write")).key;
        const { data } = await tool(x, key, "create_monitors", {
            monitors: [
                { url: "ping://one.test" },
                { url: "one.test", type: "dns", dnsType: "TXT", keyword: "v=spf1" },
                { url: "wss://one.test/s", ignoreTls: true },
                { type: "push", name: "backup", intervalSec: 3600, resendMinutes: 60 },
                {
                    url: "https://api.test/",
                    method: "POST",
                    acceptedStatus: "200-299,301",
                    headers: [{ name: "X-Key", value: "k" }],
                    invert: true,
                    maxResponseMs: 800,
                    jsonPath: "ok",
                    jsonOp: "==",
                    jsonExpected: "true",
                    group: "API",
                    tags: [{ name: "eu", color: "#1d9bf0" }],
                    description: "the api",
                },
                { url: "https://x.test/", acceptedStatus: "bogus" },
            ],
        });
        expect(data.results.map((r: any) => r.ok)).toEqual([true, true, true, true, true, false]);
        expect(data.results.map((r: any) => r.type)).toEqual([
            "ping",
            "dns",
            "websocket",
            "push",
            "http",
            undefined,
        ]);
        expect(data.results[3].pushUrl).toMatch(
            /^http:\/\/localhost:5179\/api\/push\/[A-Za-z0-9_-]{32}$/,
        );
        expect(data.results[5].error).toContain("status codes");
        const list = await tool(x, key, "list_monitors");
        expect(JSON.stringify(list.data)).not.toContain("api/push");
        const api = list.data.monitors.find((m: any) => m.name === "api.test");
        expect(api).toMatchObject({
            group: "API",
            description: "the api",
            tags: [{ name: "eu", color: "#1d9bf0" }],
        });
        const updated = await tool(x, key, "update_monitor", {
            id: api.id,
            resendMinutes: 15,
            invert: false,
        });
        expect(updated.data.ok).toBe(true);
    });
});
