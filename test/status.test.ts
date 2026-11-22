import { describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { DAY_MS } from "../src/logic";
import { statusPosts } from "../src/schema";
import { hasDatabase } from "./db";
import { crudOf, expectStatus, open } from "./helpers";

const suite = describe.skipIf(!hasDatabase);

/** Every key that appears anywhere in a JSON value. */
const keysOf = (value: unknown): Set<string> => {
    const keys = new Set<string>();
    const walk = (v: unknown) => {
        if (Array.isArray(v)) v.forEach(walk);
        else if (v && typeof v === "object")
            for (const [k, inner] of Object.entries(v)) {
                keys.add(k);
                walk(inner);
            }
    };
    walk(value);
    return keys;
};

async function publicPage() {
    const x = await open();
    const a = await x.signUp("owner@example.com");
    const web = await x.addMonitor(a, {
        name: "Website",
        url: "https://user:pw@private-host.test:8443/health?token=SECRET",
        retries: 0,
    });
    const api = await x.addMonitor(a, { name: "API", url: "https://api-host.test/v1", retries: 0 });
    const channel = await a.call<{ id: string }>("/api/uptime/channel", {
        name: "oncall",
        kind: "slack",
        config: { url: "https://hooks.test/services/T0/B0/WEBHOOKSECRET" },
    });
    await crudOf(a, "monitor").update(web.id, { channelIds: [channel.id] });
    await x.addMonitor(a, { name: "Private", url: "https://hidden.test/" });
    const page = await a.call<{ id: string }>("/api/uptime/status-page", {
        slug: "acme",
        title: "Acme status",
        description: "Live status of Acme",
        groups: [
            { name: "Customer facing", monitorIds: [web.id] },
            { name: "Back end", monitorIds: [api.id] },
        ],
    });
    const get = async (slug = "acme") => x.send(`/api/uptime/public-status?slug=${slug}`, "GET");
    return { x, a, web, api, page, channel, get };
}

suite("the public status page", () => {
    it("is open to anyone, and answers 404 for a page that does not exist", async () => {
        const { get } = await publicPage();
        await expectStatus(await get(), 200);
        await expectStatus(await get("nothing-here"), 404);
        await expectStatus(await get("Bad Slug!"), 400);
    });

    it("shows the title, groups in order, each monitor's state, and 90 days of daily uptime", async () => {
        const { x, a, web, api, get } = await publicPage();
        x.world.down.add("https://api-host.test/v1");
        await a.call("/api/uptime/check", { id: web.id });
        await a.call("/api/uptime/check", { id: api.id });
        await x.settle();
        const body = (await (await get()).json()) as any;
        expect(body).toMatchObject({
            title: "Acme status",
            description: "Live status of Acme",
            overall: "degraded",
        });
        expect(body.groups.map((g: any) => g.name)).toEqual(["Customer facing", "Back end"]);
        expect(
            body.groups.map((g: any) => g.monitors.map((m: any) => [m.name, m.state, m.uptime90d])),
        ).toEqual([[["Website", "up", 100]], [["API", "down", 0]]]);
        const days = body.groups[0].monitors[0].days;
        expect(days).toHaveLength(90);
        expect(days.at(-1)).toMatchObject({ uptime: 100 });
        expect(days[0].uptime).toBeNull();
        // The open incident, by the monitor's name, and only what is on the page.
        expect(body.incidents).toEqual([{ monitor: "API", since: expect.any(Number) }]);
    });

    it("leaks nothing private: no ids, addresses, hosts, errors, channels, accounts or other monitors", async () => {
        const { x, a, web, api, page, channel, get } = await publicPage();
        x.world.down.add("https://api-host.test/v1");
        await a.call("/api/uptime/check", { id: web.id });
        await a.call("/api/uptime/check", { id: api.id });
        await x.settle();
        await a.call("/api/uptime/status-post", {
            pageId: page.id,
            title: "Investigating",
            body: "API errors",
            severity: "major",
        });
        const text = await (await get()).text();
        for (const secret of [
            web.id,
            api.id,
            page.id,
            channel.id,
            a.id,
            "owner@example.com",
            "private-host",
            "api-host",
            "8443",
            "SECRET",
            "user",
            "pw",
            "hooks.test",
            "WEBHOOKSECRET",
            "connection refused",
            "hidden.test",
            "Private",
            "oncall",
            "https://",
        ])
            expect({ secret, leaked: text.includes(secret) }).toEqual({ secret, leaked: false });
        const allowed = new Set([
            "title",
            "description",
            "overall",
            "groups",
            "name",
            "monitors",
            "state",
            "uptime90d",
            "days",
            "day",
            "uptime",
            "incidents",
            "monitor",
            "since",
            "maintenance",
            "startsAt",
            "endsAt",
            "posts",
            "body",
            "severity",
            "resolved",
            "createdAt",
            // The page's own look, and the certificate days it chose to show.
            "logoUrl",
            "footer",
            "customCss",
            "theme",
            "locked",
            "certDaysLeft",
        ]);
        expect([...keysOf(JSON.parse(text))].filter((k) => !allowed.has(k))).toEqual([]);
    });

    it("shows the owner's posts, unresolved ones always and resolved ones for two weeks", async () => {
        const { x, a, page, get } = await publicPage();
        const post = (title: string, extra: Record<string, unknown> = {}) =>
            a.call<{ id: string }>("/api/uptime/status-post", {
                pageId: page.id,
                title,
                body: `${title} body`,
                severity: "minor",
                ...extra,
            });
        const open = await post("Ongoing");
        await post("Fixed", { resolved: true });
        const old = await post("Long ago", { resolved: true });
        await (x.db as any)
            .update(statusPosts)
            .set({ createdAt: Date.now() - 20 * DAY_MS })
            .where(eq(statusPosts.id, old.id));
        const body = (await (await get()).json()) as any;
        expect(body.posts.map((p: any) => [p.title, p.resolved, p.severity])).toEqual(
            expect.arrayContaining([
                ["Ongoing", false, "minor"],
                ["Fixed", true, "minor"],
            ]),
        );
        expect(body.posts.some((p: any) => p.title === "Long ago")).toBe(false);
        // Resolving a post updates it.
        await crudOf(a, "status-post").update(open.id, { resolved: true });
        expect(
            ((await (await get()).json()) as any).posts.find((p: any) => p.title === "Ongoing")
                .resolved,
        ).toBe(true);
    });

    it("shows maintenance windows and the maintenance state, and no incident while one is on", async () => {
        const { x, a, web, get } = await publicPage();
        await a.call("/api/uptime/maintenance", {
            title: "Database upgrade",
            startsAt: Date.now() - 1000,
            endsAt: Date.now() + 3_600_000,
            monitorIds: [web.id],
        });
        x.world.down.add("https://private-host.test:8443/health?token=SECRET");
        await a.call("/api/uptime/check", { id: web.id });
        await x.settle();
        const body = (await (await get()).json()) as any;
        expect(body.groups[0].monitors[0].state).toBe("maintenance");
        expect(body.overall).toBe("maintenance");
        expect(body.incidents).toEqual([]);
        expect(body.maintenance).toEqual([
            { title: "Database upgrade", startsAt: expect.any(Number), endsAt: expect.any(Number) },
        ]);
    });

    it("shows a paused monitor as paused and an unchecked one as unknown overall", async () => {
        const { a, web, api, get } = await publicPage();
        expect(((await (await get()).json()) as any).overall).toBe("unknown");
        await crudOf(a, "monitor").update(web.id, { paused: true });
        await crudOf(a, "monitor").update(api.id, { paused: true });
        expect(((await (await get()).json()) as any).groups[0].monitors[0].state).toBe("paused");
    });

    it("goes with its owner's edits: a renamed monitor, a removed group", async () => {
        const { a, web, page, get } = await publicPage();
        await crudOf(a, "monitor").update(web.id, { name: "Marketing site" });
        await crudOf(a, "status-page").update(page.id, {
            groups: [{ name: "Everything", monitorIds: [web.id] }],
        });
        const body = (await (await get()).json()) as any;
        expect(body.groups).toHaveLength(1);
        expect(body.groups[0].monitors[0].name).toBe("Marketing site");
        // Deleting the page takes its posts and its address with it.
        await crudOf(a, "status-page").remove(page.id);
        await expectStatus(await get(), 404);
    });
});
