import { expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { apikey, jwks } from "../src/auth-schema";
import { checks, incidents } from "../src/schema";
import { describeDatabase, TEST_DATABASE_URL } from "./db";
import { crudOf, expectStatus, hideKeys, open, type Account } from "./helpers";

type Opened = Awaited<ReturnType<typeof open>>;

const makeKey = async (who: Account, body: Record<string, unknown> = {}) =>
    who.call<{ id: string; key: string; start: string; prefix: string }>(
        "/api/auth/api-key/create",
        {
            name: "ci",
            organizationId: who.orgId,
            ...body,
        },
    );

const get = (x: Opened, path: string, key?: string, headers: HeadersInit = {}) =>
    x.send(path, "GET", undefined, key ? { authorization: `Bearer ${key}`, ...headers } : headers);

const rpc = async (x: Opened, key: string | null, method: string, params?: unknown, id = 1) => {
    const response = await x.send(
        "/mcp",
        "POST",
        { jsonrpc: "2.0", id, method, params },
        {
            accept: "application/json, text/event-stream",
            ...(key ? { "x-api-key": key } : {}),
        },
    );
    return {
        response,
        json: (await response
            .clone()
            .json()
            .catch(() => null)) as any,
    };
};
const tool = async (x: Opened, key: string, name: string, args: Record<string, unknown> = {}) => {
    const { json } = await rpc(x, key, "tools/call", { name, arguments: args });
    const text = json.result.content[0].text as string;
    return {
        isError: json.result.isError === true,
        text,
        data: json.result.isError ? null : JSON.parse(text),
    };
};

async function twoOrgs() {
    const x = await open();
    const a = await x.signUp("a@example.com");
    const b = await x.signUp("b@example.com");
    const mine = await x.addMonitor(a, {
        name: "a-site",
        url: "https://user:pw@a.test/path?token=SECRET",
    });
    const theirs = await x.addMonitor(b, { name: "b-site", url: "https://b.test/" });
    const keyA = await makeKey(a);
    const keyB = await makeKey(b);
    return { x, a, b, mine, theirs, keyA: keyA.key, keyB: keyB.key, rowA: keyA };
}

describeDatabase("API keys", () => {
    it("shows the secret once, with a prefix, and lists only what is safe to show", async () => {
        const { a, keyA, rowA } = await twoOrgs();
        expect(keyA).toStartWith("uk_");
        expect(rowA.start).toBe(keyA.slice(0, 8));
        const list = await a.call<{ apiKeys: any[] }>(
            `/api/auth/api-key/list?organizationId=${a.orgId}`,
        );
        expect(list.apiKeys).toHaveLength(1);
        expect(JSON.stringify(list)).not.toContain(keyA);
        expect(list.apiKeys[0]).toMatchObject({ name: "ci", prefix: "uk_", referenceId: a.orgId });
        expect(list.apiKeys[0].permissions).toEqual({ monitors: ["read"] });
        expect(list.apiKeys[0].rateLimitEnabled).toBe(true);
    });

    it("can be made and revoked by owners and admins, and by nobody else", async () => {
        const x = await open();
        const owner = await x.signUp("boss@example.com");
        const admin = await x.signUp("adm@example.com");
        const member = await x.signUp("mem@example.com");
        const outsider = await x.signUp("out@example.com");
        for (const [who, role] of [
            [admin, "admin"],
            [member, "member"],
        ] as const) {
            const sent = await owner.call<{ id: string }>("/api/auth/organization/invite-member", {
                email: who.email,
                role,
                organizationId: owner.orgId,
            });
            await expectStatus(
                await who.raw("/api/auth/organization/accept-invitation", {
                    invitationId: sent.id,
                }),
                200,
            );
        }
        const body = { name: "k", organizationId: owner.orgId };
        await expectStatus(await member.raw("/api/auth/api-key/create", body), 403);
        await expectStatus(await outsider.raw("/api/auth/api-key/create", body), 403);
        await expectStatus(await x.send("/api/auth/api-key/create", "POST", body), 401);
        const made = await admin.call<{ id: string; key: string }>(
            "/api/auth/api-key/create",
            body,
        );
        await expectStatus(
            await member.raw(`/api/auth/api-key/list?organizationId=${owner.orgId}`),
            403,
        );
        await expectStatus(await member.raw("/api/auth/api-key/delete", { keyId: made.id }), 403);
        await expectStatus(await outsider.raw("/api/auth/api-key/delete", { keyId: made.id }), 403);
        expect((await get(x, "/api/v1/monitors", made.key)).status).toBe(200);
        await expectStatus(await owner.raw("/api/auth/api-key/delete", { keyId: made.id }), 200);
        await expectStatus(await get(x, "/api/v1/monitors", made.key), 401);
    });

    it("refuses what a client may not choose: its own permissions and limits", async () => {
        const { a } = await twoOrgs();
        for (const extra of [{ permissions: { monitors: ["write"] } }, { rateLimitMax: 1000000 }])
            await expectStatus(
                await a.raw("/api/auth/api-key/create", {
                    name: "x",
                    organizationId: a.orgId,
                    ...extra,
                }),
                400,
            );
        await expectStatus(
            await a.raw("/api/auth/api-key/create", {
                name: "x",
                organizationId: a.orgId,
                expiresIn: 86400 * 400,
            }),
            400,
        );
        await expectStatus(
            await a.raw("/api/auth/api-key/create", {
                name: "x",
                organizationId: a.orgId,
                expiresIn: 86400 * 30,
            }),
            200,
        );
    });
});

describeDatabase("REST API", () => {
    it("answers 401 without a valid key, as JSON", async () => {
        const { x, a, keyA } = await twoOrgs();
        for (const response of [
            await get(x, "/api/v1/monitors"),
            await get(x, "/api/v1/monitors", "uk_nonsense"),
            await get(x, "/api/v1/monitors", "not-even-a-key"),
            await x.send("/api/v1/monitors", "GET", undefined, { cookie: a.cookie }),
        ]) {
            expect(response.status).toBe(401);
            expect((await response.json()).error.code).toBe("unauthorized");
        }
        expect((await get(x, "/api/v1/monitors", keyA)).status).toBe(200);
        expect(
            (await x.send("/api/v1/monitors", "GET", undefined, { "x-api-key": keyA })).status,
        ).toBe(200);
        await expectStatus(
            await x.send("/api/v1/monitors", "POST", {}, { "x-api-key": keyA }),
            405,
        );
        await expectStatus(await get(x, "/api/v1/nothing", keyA), 404);
    });

    it("refuses an expired key and a revoked one", async () => {
        const { x, a, keyA } = await twoOrgs();
        const short = await makeKey(a, { name: "short", expiresIn: 86400 });
        expect((await get(x, "/api/v1/monitors", short.key)).status).toBe(200);
        await (x.db as any)
            .update(apikey)
            .set({ expiresAt: new Date(Date.now() - 1000) })
            .where(eq(apikey.id, short.id));
        await expectStatus(await get(x, "/api/v1/monitors", short.key), 401);
        expect((await get(x, "/api/v1/monitors", keyA)).status).toBe(200);
    });

    it("limits each key on its own", async () => {
        const { x, a, keyA } = await twoOrgs();
        const limited = await x.auth.api.createApiKey({
            body: {
                name: "tiny",
                organizationId: a.orgId,
                userId: a.id,
                rateLimitMax: 2,
                rateLimitTimeWindow: 60_000,
                permissions: { monitors: ["read"] },
            },
        });
        const statuses = [];
        for (let i = 0; i < 4; i++)
            statuses.push((await get(x, "/api/v1/monitors", limited.key)).status);
        expect(statuses).toEqual([200, 200, 429, 429]);
        expect((await get(x, "/api/v1/monitors", keyA)).status).toBe(200);
    });

    it("lists the organization's monitors with the target redacted as the dashboard does", async () => {
        const { x, mine, keyA, keyB } = await twoOrgs();
        const { monitors } = await (await get(x, "/api/v1/monitors", keyA)).json();
        expect(monitors).toHaveLength(1);
        expect(monitors[0]).toMatchObject({
            id: mine.id,
            name: "a-site",
            type: "http",
            target: "https://a.test/path",
            state: "pending",
            paused: false,
            maintenance: false,
            uptime24h: null,
            uptime30d: null,
            avgResponseMs: null,
            lastCheck: null,
        });
        expect(JSON.stringify(monitors)).not.toContain("SECRET");
        expect(JSON.stringify(monitors)).not.toContain("pw");
        expect(
            (await (await get(x, "/api/v1/monitors", keyB)).json()).monitors.map(
                (m: any) => m.name,
            ),
        ).toEqual(["b-site"]);
    });

    it("says where the time goes: the last check, and the average of the checks that measured it", async () => {
        const { x, a, mine, keyA } = await twoOrgs();
        const read = async () => (await get(x, `/api/v1/monitors/${mine.id}`, keyA)).json();
        const check = () => a.call("/api/uptime/check", { id: mine.id });
        // As a check from before the parts were recorded.
        await check();
        expect(await read()).toMatchObject({ avgTiming: null, lastCheck: { timing: null } });

        const rest = { connectMs: 2, tlsMs: null, downloadMs: null };
        x.world.timing = { ...rest, dnsMs: 3, waitMs: 6 };
        await check();
        x.world.timing = { ...rest, dnsMs: 4, waitMs: 9 };
        await check();
        const detail = await read();
        expect(detail.lastCheck.timing).toEqual({ ...rest, dnsMs: 4, waitMs: 9 });
        expect(detail.avgTiming).toEqual({ ...rest, dnsMs: 3, waitMs: 7 });
        const { data } = await tool(x, keyA, "get_monitor", { id: mine.id });
        expect(data.avgTiming).toEqual(detail.avgTiming);
        expect(data.lastCheck.timing).toEqual(detail.lastCheck.timing);

        const chart = await a.call(`/api/uptime/monitor-detail?id=${mine.id}`, undefined, "GET");
        expect(chart.timing).toEqual(detail.avgTiming);
        expect(chart.series.at(-1).timing).toEqual(detail.avgTiming);

        // A point's parts go with its total, which counts maintenance. The 24 hour average does not.
        await x.db.update(checks).set({ maintenance: true }).where(eq(checks.dnsMs, 4));
        const after = await a.call(`/api/uptime/monitor-detail?id=${mine.id}`, undefined, "GET");
        expect(after.timing).toEqual({ ...rest, dnsMs: 3, waitMs: 6 });
        expect(after.series.at(-1).timing).toEqual(chart.series.at(-1).timing);
    });

    it("averages the parts over the same checks as the response time, so they never add up to more", async () => {
        const { x, a, mine, keyA } = await twoOrgs();
        const none = { dnsMs: null, connectMs: null, tlsMs: null };
        const check = async (latencyMs: number, timing: typeof x.world.timing) => {
            Object.assign(x.world, { latencyMs, timing });
            await a.call("/api/uptime/check", { id: mine.id });
        };
        // As a check from before the parts were recorded: in neither average.
        await check(1000, null);
        for (let i = 0; i < 3; i++) await check(12, { ...none, waitMs: 10, downloadMs: null });
        await check(112, { ...none, waitMs: 31, downloadMs: 75 });

        const detail = await (await get(x, `/api/v1/monitors/${mine.id}`, keyA)).json();
        expect(detail.avgResponseMs).toBe(37);
        expect(detail.avgTiming).toEqual({ ...none, waitMs: 15, downloadMs: 18 });
        const chart = await a.call(`/api/uptime/monitor-detail?id=${mine.id}`, undefined, "GET");
        expect(chart.series.at(-1)).toMatchObject({ latencyMs: 37, timing: detail.avgTiming });
    });

    it("shows the parts of a monitor that fails for being slow, and says they are of failed checks", async () => {
        const { x, a, keyA } = await twoOrgs();
        const slow = await x.addMonitor(a, { url: "https://slow.test/", maxResponseMs: 100 });
        const timing = { dnsMs: 1, connectMs: 2, tlsMs: 3, waitMs: 140, downloadMs: null };
        const check = () => a.call("/api/uptime/check", { id: slow.id });
        const read = async () => (await get(x, `/api/v1/monitors/${slow.id}`, keyA)).json();
        const chart = () => a.call(`/api/uptime/monitor-detail?id=${slow.id}`, undefined, "GET");

        Object.assign(x.world, { latencyMs: 150, timing });
        await check();
        expect(await read()).toMatchObject({
            avgResponseMs: null,
            avgTiming: timing,
            avgTimingOf: "failed",
            lastCheck: { ok: false, timing },
        });
        expect((await chart()).series.at(-1)).toMatchObject({
            latencyMs: null,
            down: true,
            timing,
        });

        const quick = { ...timing, waitMs: 5 };
        Object.assign(x.world, { latencyMs: 20, timing: quick });
        await check();
        expect(await read()).toMatchObject({
            avgResponseMs: 20,
            avgTiming: quick,
            avgTimingOf: "successful",
        });
        expect((await chart()).series.at(-1)).toMatchObject({ latencyMs: 20, timing: quick });
    });

    it("shows the parts of failed checks after an upgrade, until a successful one has measured them", async () => {
        const { x, a, keyA } = await twoOrgs();
        const site = await x.addMonitor(a, { url: "https://slow.test/", maxResponseMs: 100 });
        const check = async (latencyMs: number, timing: typeof x.world.timing) => {
            Object.assign(x.world, { latencyMs, timing });
            await a.call("/api/uptime/check", { id: site.id });
            return (await get(x, `/api/v1/monitors/${site.id}`, keyA)).json();
        };
        const timing = { dnsMs: 1, connectMs: 2, tlsMs: 3, waitMs: 140, downloadMs: null };
        // As a check from before the parts were recorded.
        expect(await check(20, null)).toMatchObject({ avgTiming: null, avgTimingOf: null });
        expect(await check(150, timing)).toMatchObject({
            avgResponseMs: 20,
            avgTiming: timing,
            avgTimingOf: "failed",
        });
        const quick = { ...timing, waitMs: 5 };
        expect(await check(20, quick)).toMatchObject({
            avgTiming: quick,
            avgTimingOf: "successful",
        });
    });

    it("gives one monitor with its checks, and 404 for another organization's", async () => {
        const { x, a, mine, theirs, keyA } = await twoOrgs();
        await a.call("/api/uptime/check", { id: mine.id });
        const detail = await (await get(x, `/api/v1/monitors/${mine.id}`, keyA)).json();
        expect(detail).toMatchObject({ id: mine.id, name: "a-site", state: "up" });
        expect(detail.recentChecks).toHaveLength(1);
        expect(detail.recentChecks[0]).toMatchObject({ ok: true, responseMs: 12 });
        expect(detail.responseTimes.length).toBeGreaterThan(0);
        expect(detail.lastCheck).toMatchObject({ ok: true, status: 200 });
        const other = await get(x, `/api/v1/monitors/${theirs.id}`, keyA);
        expect(other.status).toBe(404);
        expect((await other.json()).error.code).toBe("not_found");
        await expectStatus(await get(x, "/api/v1/monitors/nope", keyA), 404);
    });

    it("lists incidents by state and time, scoped to the organization", async () => {
        const { x, a, b, mine, theirs, keyA } = await twoOrgs();
        const db = x.db as any;
        const t = Date.now();
        await db.insert(incidents).values([
            {
                id: "i-old",
                orgId: a.orgId,
                monitorId: mine.id,
                startedAt: t - 9e6,
                resolvedAt: t - 8e6,
                durationMs: 1e6,
                reason: "old",
            },
            { id: "i-open", orgId: a.orgId, monitorId: mine.id, startedAt: t - 1e6, reason: "now" },
            {
                id: "i-theirs",
                orgId: b.orgId,
                monitorId: theirs.id,
                startedAt: t - 1e6,
                reason: "other",
            },
        ]);
        const list = async (query: string) =>
            (await (await get(x, `/api/v1/incidents${query}`, keyA)).json()).incidents.map(
                (i: any) => i.id,
            );
        expect(await list("")).toEqual(["i-open", "i-old"]);
        expect(await list("?state=open")).toEqual(["i-open"]);
        expect(await list(`?since=${new Date(t - 2e6).toISOString()}`)).toEqual(["i-open"]);
        await expectStatus(await get(x, "/api/v1/incidents?state=weird", keyA), 400);
        await expectStatus(await get(x, "/api/v1/incidents?since=yesterday-ish", keyA), 400);
    });

    it("lists the organization's status pages only", async () => {
        const { x, a, b, mine, keyA } = await twoOrgs();
        await a.call("/api/uptime/status-page", {
            slug: "a-status",
            title: "A",
            groups: [{ name: "Web", monitorIds: [mine.id] }],
        });
        await b.call("/api/uptime/status-page", { slug: "b-status", title: "B", groups: [] });
        const { statusPages } = await (await get(x, "/api/v1/status-pages", keyA)).json();
        expect(statusPages.map((p: any) => p.slug)).toEqual(["a-status"]);
        expect(statusPages[0].groups[0]).toMatchObject({
            name: "Web",
            monitors: [{ name: "a-site", state: "pending" }],
        });
    });
});

describeDatabase("MCP", () => {
    it("serves initialize, tools/list and tools/call with an API key", async () => {
        const { x, keyA } = await twoOrgs();
        const init = await rpc(x, keyA, "initialize", {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test", version: "1" },
        });
        expect(init.response.status).toBe(200);
        expect(init.json.result.serverInfo.name).toBe("wakebird");
        const list = await rpc(x, keyA, "tools/list");
        const names = list.json.result.tools.map((t: any) => t.name).sort();
        expect(names).toEqual([
            "check_monitor_now",
            "create_channel",
            "create_monitors",
            "create_status_page",
            "delete_channel",
            "delete_monitor",
            "get_monitor",
            "get_status_page",
            "import_config",
            "list_channels",
            "list_incidents",
            "list_locations",
            "list_monitors",
            "pause_monitor",
            "post_status_update",
            "read_status_page",
            "recent_changes",
            "set_monitor_badges",
            "setup_monitoring",
            "test_channel",
            "update_monitor",
            "update_status_page",
        ]);
        const reading = [
            "get_monitor",
            "get_status_page",
            "list_channels",
            "list_incidents",
            "list_locations",
            "list_monitors",
            "read_status_page",
            "recent_changes",
        ];
        for (const t of list.json.result.tools)
            expect(t.annotations.readOnlyHint).toBe(reading.includes(t.name));
        const called = await tool(x, keyA, "list_monitors");
        expect(called.data.monitors.map((m: any) => m.name)).toEqual(["a-site"]);
    });

    it("works with the key as a bearer token too, and refuses without one, pointing at OAuth", async () => {
        const { x, keyA } = await twoOrgs();
        const message = { jsonrpc: "2.0", id: 1, method: "tools/list" };
        const headers = { accept: "application/json, text/event-stream" };
        expect(
            (await x.send("/mcp", "POST", message, { ...headers, authorization: `Bearer ${keyA}` }))
                .status,
        ).toBe(200);
        const none = await x.send("/mcp", "POST", message, headers);
        expect(none.status).toBe(401);
        expect(none.headers.get("www-authenticate")).toContain("resource_metadata=");
        await expectStatus(
            await x.send("/mcp", "POST", message, { ...headers, "x-api-key": "uk_wrong" }),
            401,
        );
        await expectStatus(
            await x.send("/mcp", "GET", undefined, { ...headers, "x-api-key": keyA }),
            405,
        );
    });

    it("scopes every tool to the key's organization", async () => {
        const { x, a, b, mine, theirs, keyA } = await twoOrgs();
        expect((await tool(x, keyA, "get_monitor", { id: mine.id })).data.name).toBe("a-site");
        const foreign = await tool(x, keyA, "get_monitor", { id: theirs.id });
        expect(foreign).toMatchObject({ isError: true, text: "No such monitor" });
        await a.call("/api/uptime/status-page", { slug: "a-status", title: "A", groups: [] });
        await b.call("/api/uptime/status-page", { slug: "b-status", title: "B", groups: [] });
        expect((await tool(x, keyA, "get_status_page", { slug: "a-status" })).data.title).toBe("A");
        expect(await tool(x, keyA, "get_status_page", { slug: "b-status" })).toMatchObject({
            isError: true,
        });
        const db = x.db as any;
        const t = Date.now();
        await db.insert(incidents).values([
            { id: "m-mine", orgId: a.orgId, monitorId: mine.id, startedAt: t - 1000, reason: "a" },
            {
                id: "m-theirs",
                orgId: b.orgId,
                monitorId: theirs.id,
                startedAt: t - 1000,
                reason: "b",
            },
        ]);
        const open = await tool(x, keyA, "list_incidents", { state: "open" });
        expect(open.data.incidents.map((i: any) => i.id)).toEqual(["m-mine"]);
        const since = new Date(t - 60_000).toISOString();
        const changes = await tool(x, keyA, "recent_changes", { since });
        expect(changes.data.changes.map((c: any) => c.monitor)).toEqual(["a-site"]);
        expect(await tool(x, keyA, "recent_changes", { since: "soon" })).toMatchObject({
            isError: true,
        });
    });

    it("lists recent changes newest first: down, up and maintenance", async () => {
        const { x, a, mine, keyA } = await twoOrgs();
        const db = x.db as any;
        const t = Date.now();
        await db.insert(incidents).values([
            {
                id: "c1",
                orgId: a.orgId,
                monitorId: mine.id,
                startedAt: t - 50_000,
                resolvedAt: t - 30_000,
                durationMs: 20_000,
                reason: "boom",
            },
            { id: "c2", orgId: a.orgId, monitorId: mine.id, startedAt: t - 5_000, reason: "again" },
            {
                id: "c0",
                orgId: a.orgId,
                monitorId: mine.id,
                startedAt: t - 9e6,
                resolvedAt: t - 8e6,
                durationMs: 1e6,
                reason: "too old",
            },
        ]);
        await crudOf(a, "maintenance").create({
            title: "patching",
            startsAt: t - 20_000,
            endsAt: t - 10_000,
            monitorIds: [mine.id],
        });
        await crudOf(a, "maintenance").create({
            title: "later",
            startsAt: t + 3_600_000,
            endsAt: t + 7_200_000,
            monitorIds: [mine.id],
        });
        const { data } = await tool(x, keyA, "recent_changes", {
            since: new Date(t - 60_000).toISOString(),
        });
        expect(data.changes.map((c: any) => c.event)).toEqual([
            "down",
            "maintenance_ended",
            "maintenance_started",
            "up",
            "down",
        ]);
        const times = data.changes.map((c: any) => Date.parse(c.at));
        expect(times).toEqual([...times].sort((p, q) => q - p));
        expect(data.changes[0]).toMatchObject({ monitor: "a-site", detail: "again" });
        expect(data.changes[1].detail).toBe("patching");
    });

    it("never stores or lists a key in the clear, so a log of the tables cannot leak it", async () => {
        const { x, keyA } = await twoOrgs();
        const rows = await x.rows(apikey);
        expect(JSON.stringify(rows)).not.toContain(keyA);
    });
});

describeDatabase("OAuth for MCP clients", () => {
    it("serves discovery at the origin root", async () => {
        const x = await open();
        const resource = await (
            await x.send("/.well-known/oauth-protected-resource/mcp", "GET")
        ).json();
        expect(resource).toMatchObject({
            resource: "http://localhost:5179/mcp",
            authorization_servers: ["http://localhost:5179/api/auth"],
        });
        const server = await (
            await x.send("/.well-known/oauth-authorization-server/api/auth", "GET")
        ).json();
        expect(server).toMatchObject({
            issuer: "http://localhost:5179/api/auth",
            authorization_endpoint: "http://localhost:5179/api/auth/oauth2/authorize",
            registration_endpoint: "http://localhost:5179/api/auth/oauth2/register",
        });
        expect(server.code_challenge_methods_supported).toContain("S256");
    });

    it("registers clients itself, a few per hour", async () => {
        const x = await open();
        const register = () =>
            x.send(
                "/api/auth/oauth2/register",
                "POST",
                {
                    client_name: "agent",
                    redirect_uris: ["http://127.0.0.1:33418/callback"],
                    token_endpoint_auth_method: "none",
                },
                { "x-forwarded-for": "203.0.113.7" },
            );
        const first = await register();
        expect(first.status).toBe(201);
        expect((await first.json()).client_id).toBeTruthy();
        const statuses = [];
        for (let i = 0; i < 12; i++) statuses.push((await register()).status);
        expect(statuses).toContain(429);
    });

    it("sends an unsigned visitor of /authorize to the sign-in page", async () => {
        const x = await open();
        const registered = await (
            await x.send(
                "/api/auth/oauth2/register",
                "POST",
                {
                    client_name: "agent",
                    redirect_uris: ["http://127.0.0.1:33418/callback"],
                    token_endpoint_auth_method: "none",
                },
                { "x-forwarded-for": "203.0.113.9" },
            )
        ).json();
        const query = new URLSearchParams({
            response_type: "code",
            client_id: registered.client_id,
            redirect_uri: "http://127.0.0.1:33418/callback",
            scope: "monitors:read",
            code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
            code_challenge_method: "S256",
            resource: "http://localhost:5179/mcp",
            state: "s",
        });
        const response = await x.send(`/api/auth/oauth2/authorize?${query}`, "GET");
        expect(response.status).toBe(302);
        const location = new URL(response.headers.get("location")!, "http://localhost:5179");
        expect(location.pathname).toBe("/signin");
        expect(location.searchParams.get("client_id")).toBe(registered.client_id);
        expect(location.searchParams.get("sig")).toBeTruthy();
    });

    it("completes sign-in, consent and the token exchange, then serves /mcp for the account's first team", async () => {
        const x = await open();
        const user = await x.signUp("agent-owner@example.com");
        await x.addMonitor(user, { name: "oauth-site" });
        const registered = await (
            await x.send(
                "/api/auth/oauth2/register",
                "POST",
                {
                    client_name: "Test agent",
                    redirect_uris: ["http://localhost:33418/callback"],
                    token_endpoint_auth_method: "none",
                },
                { "x-forwarded-for": "203.0.113.20" },
            )
        ).json();
        const verifier = "v".repeat(64);
        const challenge = new Bun.CryptoHasher("sha256").update(verifier).digest("base64url");
        const authorize = new URLSearchParams({
            response_type: "code",
            client_id: registered.client_id,
            redirect_uri: "http://localhost:33418/callback",
            scope: "monitors:read offline_access",
            code_challenge: challenge,
            code_challenge_method: "S256",
            resource: "http://localhost:5179/mcp",
            state: "xyz",
        });
        const toLogin = await x.send(`/api/auth/oauth2/authorize?${authorize}`, "GET");
        const login = new URL(toLogin.headers.get("location")!, "http://localhost:5179");
        const signIn = await x.send(
            "/api/auth/sign-in/email",
            "POST",
            {
                email: user.email,
                password: "correct horse battery",
                oauth_query: login.search.slice(1),
            },
            { "x-forwarded-for": "203.0.113.21" },
        );
        expect(signIn.status).toBe(200);
        const cookie = signIn.headers
            .getSetCookie()
            .map((c) => c.split(";")[0])
            .join("; ");
        const next = await signIn.json();
        expect(next.redirect).toBe(true);
        const consentUrl = new URL(next.url, "http://localhost:5179");
        expect(consentUrl.pathname).toBe("/oauth/consent");
        const consent = await x.send(
            "/api/auth/oauth2/consent",
            "POST",
            { accept: true, oauth_query: consentUrl.search.slice(1) },
            { cookie },
        );
        expect(consent.status).toBe(200);
        const back = new URL((await consent.json()).url);
        expect(back.origin + back.pathname).toBe("http://localhost:33418/callback");
        expect(back.searchParams.get("state")).toBe("xyz");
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
                    redirect_uri: "http://localhost:33418/callback",
                    client_id: registered.client_id,
                    code_verifier: verifier,
                    resource: "http://localhost:5179/mcp",
                }),
            }),
        );
        expect(exchange.status).toBe(200);
        const { access_token, refresh_token } = await exchange.json();
        const message = {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "list_monitors", arguments: {} },
        };
        const called = await x.send("/mcp", "POST", message, {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${access_token}`,
        });
        expect(called.status).toBe(200);
        const text = (await called.json()).result.content[0].text;
        expect(JSON.parse(text).monitors.map((m: any) => m.name)).toEqual(["oauth-site"]);
        await expectStatus(
            await x.send("/api/v1/monitors", "GET", undefined, {
                authorization: `Bearer ${access_token}`,
            }),
            401,
        );

        // After the auth secret changed, the agent renews its access without a person, whatever strangers send.
        await hideKeys(x.db, 150);
        const before = (await x.rows(jwks)).length;
        const changed = await open({ authSecret: "y".repeat(40), databaseUrl: TEST_DATABASE_URL! });
        const made = [{ alg: "EdDSA", kid: "made-up" }, { sub: "nobody" }, "signature"]
            .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
            .join(".");
        const ask = (token: string) =>
            changed.send("/mcp", "POST", message, {
                accept: "application/json, text/event-stream",
                authorization: `Bearer ${token}`,
            });
        const strangers = await Promise.all(Array.from({ length: 200 }, () => ask(made)));
        // A server that is too busy to store its new key in time refuses with 500, and that is refused too.
        for (const { status } of strangers) expect([401, 500]).toContain(status);
        // Once the server is through with the crowd, it says 401 again.
        let one = await ask(made);
        for (let i = 0; i < 10 && one.status === 500; i++) one = await ask(made);
        expect(one.status).toBe(401);
        await expectStatus(await changed.send("/api/auth/jwks", "GET"), 200);
        // Only now: the crowd may be sent away before the key is stored.
        expect((await x.rows(jwks)).length).toBe(before + 1);
        expect((await ask(access_token)).status).toBe(401);
        const renewed = await changed.app.handle(
            new Request("http://localhost/api/auth/oauth2/token", {
                method: "POST",
                headers: {
                    "content-type": "application/x-www-form-urlencoded",
                    origin: "http://localhost:5179",
                },
                body: new URLSearchParams({
                    grant_type: "refresh_token",
                    refresh_token,
                    client_id: registered.client_id,
                    resource: "http://localhost:5179/mcp",
                }),
            }),
        );
        expect(renewed.status).toBe(200);
        expect((await ask((await renewed.json()).access_token)).status).toBe(200);
    });
});
