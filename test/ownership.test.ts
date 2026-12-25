import { describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { checks, maintenance, monitors, statusPages } from "../src/schema";
import { hasDatabase } from "./db";
import { crudOf, expectStatus, open } from "./helpers";

async function twoAccounts() {
    const x = await open();
    const a = await x.signUp("a@example.com");
    const b = await x.signUp("b@example.com");
    const mine = {
        monitor: await x.addMonitor(a, { name: "a-site" }),
        channel: await a.call<{ id: string }>("/api/uptime/channel", {
            name: "a-slack",
            kind: "slack",
            config: { url: "https://hooks.test/services/T0/B0/SECRET" },
        }),
        page: await a.call<{ id: string }>("/api/uptime/status-page", {
            slug: "a-status",
            title: "A",
            groups: [],
        }),
    };
    const window = await a.call<{ id: string }>("/api/uptime/maintenance", {
        title: "a-window",
        startsAt: Date.now() - 1000,
        endsAt: Date.now() + 60_000,
        monitorIds: [mine.monitor.id],
    });
    return { x, a, b, ...mine, window };
}

describe.skipIf(!hasDatabase)("signed out", () => {
    it("is refused (401) everywhere except the public status page", async () => {
        const x = await open();
        const calls: [string, string, unknown?][] = [
            ["GET", "/api/uptime/overview"],
            ["GET", "/api/uptime/monitor-detail?id=x"],
            ["POST", "/api/uptime/check", { id: "x" }],
            ["POST", "/api/uptime/test-channel", { id: "x" }],
            ["POST", "/api/uptime/monitor/query", {}],
            ["POST", "/api/uptime/monitor", { name: "n", url: "https://x.test/" }],
            ["POST", "/api/uptime/channel/query", {}],
            ["POST", "/api/uptime/status-page/query", {}],
            ["POST", "/api/uptime/status-post/query", {}],
            ["POST", "/api/uptime/maintenance/query", {}],
            ["POST", "/api/uptime/incident/query", {}],
        ];
        for (const [method, path, body] of calls)
            await expectStatus(await x.send(path, method, body), 401);
        await expectStatus(
            await x.send("/api/uptime/overview", "GET", undefined, {
                cookie: "uptime-kit.session_token=forged.value",
            }),
            401,
        );
        await expectStatus(await x.send("/api/uptime/public-status?slug=nope", "GET"), 404);
        // The page tells an ended session by this code, and other refusals have their own.
        for (const path of [
            "update-user",
            "organization/invite-member",
            "organization/remove-member",
            "api-key/delete",
            "passkey/delete-passkey",
        ]) {
            const body = {
                name: "n",
                id: "x",
                keyId: "x",
                memberIdOrEmail: "x",
                email: "a@b.test",
                role: "member",
            };
            const response = await x.send(`/api/auth/${path}`, "POST", body);
            expect([path, response.status, ((await response.json()) as any).code]).toEqual([
                path,
                401,
                "UNAUTHORIZED",
            ]);
        }
    });
});

describe.skipIf(!hasDatabase)("signed in", () => {
    it("answers 400, not 500, to an update that only sets a field to null", async () => {
        const { x, a, monitor, channel, page, window } = await twoAccounts();
        const post = await a.call<{ id: string }>("/api/uptime/status-post", {
            pageId: page.id,
            title: "a-post",
        });
        for (const [resource, id, data] of [
            ["channel", channel.id, { config: null }],
            ["monitor", monitor.id, { headers: null }],
            ["status-page", page.id, { title: null }],
            ["status-post", post.id, { title: null }],
            ["maintenance", window.id, { title: null }],
        ] as const)
            await expectStatus(await crudOf(a, resource).update(id, data), 400);
        // This one may be empty.
        await expectStatus(
            await crudOf(a, "maintenance").update(window.id, { activeFrom: null }),
            200,
        );
        const [row] = await x.rows(monitors);
        expect(row.name).toBe("a-site");
    });

    it("holds when another better-auth app's cookie arrives first", async () => {
        const x = await open();
        const { cookie } = await x.signUp();
        const both = `better-auth.session_token=other.app; ${cookie}`;
        await expectStatus(
            await x.send("/api/uptime/overview", "GET", undefined, { cookie: both }),
            200,
        );
    });
});

describe.skipIf(!hasDatabase)("one account never reaches another's data", () => {
    it("lists only its own rows", async () => {
        const { a, b, x } = await twoAccounts();
        await x.addMonitor(b, { name: "b-site" });
        for (const resource of ["monitor", "channel", "status-page", "maintenance"]) {
            const rows = await crudOf(b, resource).list();
            expect(
                rows.filter((row) => String(row.name ?? row.title ?? row.slug).startsWith("a-")),
            ).toEqual([]);
        }
        expect((await crudOf(b, "monitor").list()).map((m) => m.name)).toEqual(["b-site"]);
        expect((await crudOf(a, "monitor").list()).map((m) => m.name)).toEqual(["a-site"]);
        expect((await b.call("/api/uptime/overview")).monitors.map((m: any) => m.name)).toEqual([
            "b-site",
        ]);
    });

    it("answers 404 to a get, update or delete of another account's row, and changes nothing", async () => {
        const { a, b, monitor, channel, page, window } = await twoAccounts();
        const rows: [string, string, unknown][] = [
            ["monitor", monitor.id, { name: "hijacked" }],
            ["channel", channel.id, { name: "hijacked" }],
            ["status-page", page.id, { title: "hijacked" }],
            ["maintenance", window.id, { title: "hijacked" }],
        ];
        for (const [resource, id, patch] of rows) {
            const crud = crudOf(b, resource);
            await expectStatus(await crud.get(id), 404);
            await expectStatus(await crud.update(id, patch), 404);
            await expectStatus(await crud.remove(id), 404);
            const own = await crudOf(a, resource).get(id);
            expect(own.status).toBe(200);
            expect(JSON.stringify(await own.json())).not.toContain("hijacked");
        }
    });

    it("answers 404 to check-now, a chart, a test notification and a post on another account's things", async () => {
        const { b, monitor, channel, page } = await twoAccounts();
        await expectStatus(await b.raw("/api/uptime/check", { id: monitor.id }), 404);
        await expectStatus(await b.raw(`/api/uptime/monitor-detail?id=${monitor.id}`), 404);
        await expectStatus(await b.raw("/api/uptime/test-channel", { id: channel.id }), 404);
        await expectStatus(
            await b.raw("/api/uptime/status-post", { pageId: page.id, title: "t", body: "b" }),
            404,
        );
    });

    it("sends nothing through another account's channel on a test, and records no check for it", async () => {
        const { x, b, monitor, channel } = await twoAccounts();
        await b.raw("/api/uptime/test-channel", { id: channel.id });
        await b.raw("/api/uptime/check", { id: monitor.id });
        expect(x.notifier.sent).toEqual([]);
        expect(await x.rows(checks)).toEqual([]);
    });

    it("refuses to attach, show or silence another account's things by id", async () => {
        const { x, a, b, monitor, channel } = await twoAccounts();
        const mine = await x.addMonitor(b, { name: "b-site" });
        await expectStatus(
            await b.raw("/api/uptime/monitor", {
                name: "n",
                url: "https://x.test/",
                channelIds: [channel.id],
            }),
            400,
        );
        await expectStatus(
            await crudOf(b, "monitor").update(mine.id, { channelIds: [channel.id] }),
            400,
        );
        await expectStatus(
            await b.raw("/api/uptime/status-page", {
                slug: "b-status",
                title: "B",
                groups: [{ name: "g", monitorIds: [monitor.id] }],
            }),
            400,
        );
        const page = await b.call<{ id: string }>("/api/uptime/status-page", {
            slug: "b-status",
            title: "B",
            groups: [],
        });
        await expectStatus(
            await crudOf(b, "status-page").update(page.id, {
                groups: [{ name: "g", monitorIds: [monitor.id] }],
            }),
            400,
        );
        await expectStatus(
            await b.raw("/api/uptime/maintenance", {
                title: "m",
                startsAt: 1,
                endsAt: 2,
                monitorIds: [monitor.id],
            }),
            400,
        );
        await expectStatus(
            await b.raw("/api/uptime/status-page", { slug: "a-status", title: "B", groups: [] }),
            409,
        );
        await expectStatus(
            await crudOf(b, "status-page").update(page.id, { slug: "a-status" }),
            409,
        );
        expect((await crudOf(a, "status-page").list())[0].title).toBe("A");
    });

    it("stamps the caller's organization whatever the request says", async () => {
        const { x, a, b } = await twoAccounts();
        const response = await b.raw("/api/uptime/monitor", {
            name: "mine",
            url: "https://x.test/",
            orgId: a.orgId,
        });
        expect([200, 400]).toContain(response.status);
        for (const row of (await x.rows(monitors)) as any[])
            if (row.name === "mine") expect(row.orgId).toBe(b.orgId);
    });
});

describe.skipIf(!hasDatabase)("events and checks stay inside an account", () => {
    it("never notifies through a channel of another account, even when an id was planted", async () => {
        const { x, a, b, channel } = await twoAccounts();
        const mine = await x.addMonitor(b, { name: "b-site", retries: 0 });
        await (x.db as any)
            .update(monitors)
            .set({ channelIds: [channel.id] })
            .where(eq(monitors.id, mine.id));
        x.world.down.add("https://site.test/");
        await b.call("/api/uptime/check", { id: mine.id });
        await x.settle();
        expect(x.notifier.sent).toEqual([]);
        const own = await x.addMonitor(a, { name: "a2", retries: 0, channelIds: [channel.id] });
        await a.call("/api/uptime/check", { id: own.id });
        await x.settle();
        expect(x.notifier.sent.map((s) => s.notice.monitor?.name)).toEqual(["a2"]);
    });

    it("ignores a maintenance window of another account, even one that names the monitor", async () => {
        const { x, a, b, monitor } = await twoAccounts();
        const mine = await x.addMonitor(b, { name: "b-site", retries: 0 });
        await (x.db as any).insert(maintenance).values({
            orgId: a.orgId,
            title: "planted",
            startsAt: Date.now() - 1000,
            endsAt: Date.now() + 60_000,
            monitorIds: [mine.id, monitor.id],
        });
        x.world.down.add("https://site.test/");
        await b.call("/api/uptime/check", { id: mine.id });
        const overview = await b.call("/api/uptime/overview");
        expect(overview.monitors[0]).toMatchObject({ state: "down", maintenance: false });
    });

    it("opens an incident under the monitor's owner, and only the owner sees it", async () => {
        const { x, a, b } = await twoAccounts();
        const open = await x.addMonitor(a, { name: "a3", url: "https://a3.test/", retries: 0 });
        x.world.down.add("https://a3.test/");
        await a.call("/api/uptime/check", { id: open.id });
        await x.settle();
        expect(await crudOf(a, "incident").list()).toHaveLength(1);
        expect(await crudOf(b, "incident").list()).toEqual([]);
        await expectStatus(
            await crudOf(b, "incident").get((await crudOf(a, "incident").list())[0].id),
            404,
        );
    });

    it("shows a public page only the monitors of the page's owner, even when its groups name others", async () => {
        const { x, monitor, page, b } = await twoAccounts();
        const mine = await x.addMonitor(b, { name: "b-site" });
        await (x.db as any)
            .update(statusPages)
            .set({ groups: [{ name: "g", monitorIds: [monitor.id, mine.id] }] })
            .where(eq(statusPages.id, page.id));
        await x.checkDue();
        const body = (await (
            await x.send("/api/uptime/public-status?slug=a-status", "GET")
        ).json()) as any;
        expect(body.groups[0].monitors.map((m: any) => m.name)).toEqual(["a-site"]);
    });
});
