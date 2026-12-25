import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { badgeContent, badgeSvg } from "../src/badges";
import { encryptSecret } from "../src/mail";
import { rssFeed, safeCss, unlockToken, unlocked, xml } from "../src/pages";
import { instanceSettings, statusPages } from "../src/schema";
import { DEFAULT_LOOK, DESIGNS, DESIGN_IDS } from "../web/shared/designs";
import { describeDatabase, TEST_DATABASE_URL } from "./db";
import { crudOf, expectStatus, open as openApp, type Account } from "./helpers";

const suite = describeDatabase;
const open = openApp;
type Opened = Awaited<ReturnType<typeof open>>;

describe("custom CSS", () => {
    it("cannot close the style element or load another site", () => {
        const css = safeCss(
            '@import url(https://evil.test/a.css);\nbody{background:url("https://evil.test/x.png")} </style><script>alert(1)</script> @\\69mport "//e.test/x";a{color:red}',
        );
        expect(css).not.toMatch(/@import|<\/?style|evil\.test|\\/i);
        expect(css).toContain("a{color:red}");
        expect(safeCss("a { background: url(/local.png); color: #fff }")).toContain(
            "url(/local.png)",
        );
    });

    it("does not let two halves around a removed part form it again", () => {
        const css = safeCss(
            '@im@im@import;port;port "//evil.test/x"; <sty<stylele> a{b:url(<stylehttps://evil.test/y)}',
        );
        expect(css).not.toMatch(/@import|<\/?style|url\([^)]*evil\.test/i);
        expect(safeCss("a{b:url( ' /\t/evil.test/x")).toBe("a{b:url()");
        expect(safeCss("a{b:url(ht\ntps://evil.test/x)}")).toBe("a{b:url()}");
        expect(safeCss("/* url( */ a{b:url(https://evil.test/x)}")).toBe("/* url( */ a{b:url()}");
    });
});

describe("unlock tokens", () => {
    const page = { id: "p1", passwordHash: "hash-a" };
    it("open one page until they expire or its password changes", () => {
        const token = unlockToken("s".repeat(32), page, 1000);
        expect(unlocked("s".repeat(32), page, token, 2000)).toBe(true);
        expect(unlocked("s".repeat(32), page, token, 1000 + 13 * 3600_000)).toBe(false);
        expect(unlocked("s".repeat(32), { ...page, passwordHash: "hash-b" }, token, 2000)).toBe(
            false,
        );
        expect(unlocked("s".repeat(32), { ...page, id: "p2" }, token, 2000)).toBe(false);
        expect(unlocked("t".repeat(32), page, token, 2000)).toBe(false);
        expect(unlocked("s".repeat(32), page, undefined)).toBe(false);
        expect(unlocked("s".repeat(32), page, "9999999999999.x", 2000)).toBe(false);
    });
});

describe("feed and badge text", () => {
    it("escapes markup in the feed", () => {
        expect(xml(`<a href="x">&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&apos;&lt;/a&gt;");
        const feed = rssFeed({ title: "A & B", description: "", link: "https://x.test/status/a" }, [
            { id: "post:1", title: "<script>x</script>", body: "]]> & more", at: 0 },
        ]);
        expect(feed).toContain("<title>A &amp; B</title>");
        expect(feed).toContain("&lt;script&gt;x&lt;/script&gt;");
        expect(feed).not.toContain("<script>");
    });

    it("draws a state, a percentage and a time, with the label escaped", () => {
        const figures = {
            name: "Site <1>",
            state: "up",
            uptime24h: 99.5,
            uptime7d: null,
            uptime30d: 90,
            avgLatencyMs: 120,
        };
        const svg = (kind: Parameters<typeof badgeContent>[0], f = figures) => {
            const b = badgeContent(kind, f);
            return badgeSvg(b.label, b.value, b.color);
        };
        expect(svg("status")).toContain(">up<");
        expect(svg("status")).toContain("Site &lt;1&gt;");
        expect(svg("status", { ...figures, state: "down" })).toContain("#d1453b");
        expect(svg("status", { ...figures, state: "maintenance" })).toContain(">maintenance<");
        expect(svg("status", { ...figures, state: "paused" })).toContain(">paused<");
        expect(svg("uptime/24h")).toContain(">99.5%<");
        expect(svg("uptime/7d")).toContain(">n/a<");
        expect(svg("uptime/30d")).toContain(">90%<");
        expect(svg("response-time")).toContain(">120 ms<");
    });
});

const pageWith = async (x: Opened, a: Account, extra: Record<string, unknown> = {}) => {
    const m = await x.addMonitor(a, {
        name: "Secret Service Name",
        url: "https://site.test/",
        retries: 0,
    });
    const page = await a.call<{ id: string }>("/api/uptime/status-page", {
        slug: "acme",
        title: "Acme",
        groups: [{ name: "Core", monitorIds: [m.id] }],
        ...extra,
    });
    return { m, page };
};
const status = (x: Opened, slug = "acme", token?: string) =>
    x.send(`/api/uptime/public-status?slug=${slug}${token ? `&token=${token}` : ""}`, "GET");
const unlock = (x: Opened, password: string, slug = "acme", headers: HeadersInit = {}) =>
    x.send("/api/uptime/unlock-page", "POST", { slug, password }, headers);

suite("status page settings", () => {
    it("takes an https logo, a short footer and a theme, and refuses the rest", async () => {
        const x = await open();
        const a = await x.signUp();
        const pages = crudOf(a, "status-page");
        const base = { slug: "s1", title: "S", groups: [] };
        for (const logoUrl of ["http://x.test/l.png", "javascript:alert(1)", "https://x.test/a b"])
            await expectStatus(await pages.create({ ...base, logoUrl }), 400);
        await expectStatus(await pages.create({ ...base, footer: "x".repeat(501) }), 400);
        await expectStatus(await pages.create({ ...base, theme: "neon" }), 400);
        await expectStatus(await pages.create({ ...base, customCss: "a".repeat(10241) }), 400);
        const made = await a.call<{ id: string }>("/api/uptime/status-page", {
            ...base,
            logoUrl: "https://x.test/l.png",
            footer: "© Acme",
            theme: "dark",
            showCertExpiry: true,
            noindex: true,
        });
        const [row] = await pages.list({ field: "id", op: "eq", value: made.id });
        expect(row).toMatchObject({
            logoUrl: "https://x.test/l.png",
            footer: "© Acme",
            theme: "dark",
            showCertExpiry: true,
            noindex: true,
            locked: false,
        });
        expect(row.passwordHash).toBeUndefined();
        const body = (await (await status(x, "s1")).json()) as any;
        expect(body).toMatchObject({
            logoUrl: "https://x.test/l.png",
            theme: "dark",
            locked: false,
        });
    });

    it("keeps Signal until a page chooses, and refuses a look it does not know, naming the ones it does", async () => {
        const x = await open();
        const a = await x.signUp();
        const pages = crudOf(a, "status-page");
        const base = { slug: "look", title: "L", groups: [] };
        const plain = await a.call<{ id: string }>("/api/uptime/status-page", base);
        expect(((await (await status(x, "look")).json()) as any).look).toEqual(DEFAULT_LOOK);
        const refused = await pages.update(plain.id, { design: "neon" });
        await expectStatus(refused.clone(), 400);
        const said = await refused.text();
        for (const design of DESIGN_IDS) expect(said).toContain(design);
        for (const bad of [
            { brandColor: "orange" },
            { brandColor: "#fff" },
            { brandColor: "#123456;}" },
            { corners: "4px" },
            { width: "9999px" },
            { history: "no" },
            { headerUrl: "http://x.test/a.png" },
            { headerUrl: "data:image/svg+xml,x" },
            { headerUrl: 'https://x.test/"onerror=1' },
        ])
            await expectStatus(await pages.update(plain.id, bad), 400);
        const image = await (await pages.update(plain.id, { headerUrl: "http://x.test/a" })).text();
        expect(image).toContain("an https address of an image");
        expect(image).not.toContain("^(https");
        for (const setting of ["design", "theme", "brandColor", "title"]) {
            const nothing = await pages.update(plain.id, { [setting]: null });
            await expectStatus(nothing.clone(), 400);
            expect(await nothing.text()).toContain(`design is one of: ${DESIGN_IDS.join(", ")}.`);
        }
        const look = {
            design: "banner",
            brandColor: "#7c3aed",
            brandUp: true,
            corners: "round",
            width: "wide",
            history: "hide",
            headerUrl: "https://x.test/a.jpg",
        };
        await expectStatus(await pages.update(plain.id, look), 200);
        expect(((await (await status(x, "look")).json()) as any).look).toEqual(look);
        // The lock screen wears it too.
        await a.call("/api/uptime/set-page-password", { id: plain.id, password: "hunter22" });
        const locked = (await (await status(x, "look")).json()) as any;
        expect(locked).toMatchObject({ locked: true, look });
    });

    it("previews a team's own page, a locked one too, and no other team's", async () => {
        const x = await open();
        const a = await x.signUp();
        const b = await x.signUp("b@example.com");
        const { page } = await pageWith(x, a);
        await a.call("/api/uptime/set-page-password", { id: page.id, password: "hunter22" });
        const preview = (who: Account | null) =>
            who
                ? who.raw(`/api/uptime/preview-status-page?id=${page.id}`)
                : x.send(`/api/uptime/preview-status-page?id=${page.id}`, "GET");
        const mine = await preview(a);
        await expectStatus(mine.clone(), 200);
        const shown = (await mine.json()) as any;
        expect(shown.locked).toBe(false);
        expect(shown.groups[0].monitors[0].name).toBe("Secret Service Name");
        await expectStatus(await preview(b), 404);
        await expectStatus(await preview(null), 401);
    });

    for (const [settings, smtpPasswordEnc] of [
        ["working", ""],
        // As after a changed AUTH_SECRET.
        ["unreadable", encryptSecret("another secret".repeat(3), "hunter2")],
    ] as const)
        it(`previews the subscribe form as visitors see it, with ${settings} mail settings`, async () => {
            const first = await open();
            const a = await first.signUp();
            const { page } = await pageWith(first, a);
            await first.db.update(statusPages).set({ emailUpdates: "all" });
            await first.db.insert(instanceSettings).values({
                id: "instance",
                smtpHost: "mail.test",
                mailFrom: "status@acme.test",
                smtpPasswordEnc,
                updatedAt: Date.now(),
                updatedBy: "",
            });
            const x = await open({
                edition: "self-hosted",
                mailer: undefined,
                databaseUrl: TEST_DATABASE_URL!,
            });
            const visitor = await status(x);
            const path = `/api/uptime/preview-status-page?id=${page.id}`;
            const preview = await x.send(path, "GET", undefined, { cookie: a.cookie });
            for (const shown of [visitor, preview]) {
                await expectStatus(shown.clone(), 200);
                expect(((await shown.json()) as any).subscribe).toBe(settings === "working");
            }
        });

    it("cleans custom CSS when it is saved", async () => {
        const x = await open();
        const a = await x.signUp();
        const made = await a.call<{ id: string }>("/api/uptime/status-page", {
            slug: "css",
            title: "C",
            groups: [],
            customCss: "@import url(https://evil.test/x.css); h1{color:red} </style>",
        });
        const [row] = await crudOf(a, "status-page").list({
            field: "id",
            op: "eq",
            value: made.id,
        });
        expect(row.customCss).not.toMatch(/import|evil|style/);
        expect(row.customCss).toContain("h1{color:red}");
        await expectStatus(
            await crudOf(a, "status-page").update(made.id, {
                customCss: "x{}@import 'a';".padEnd(5000, " ") + "é".repeat(3000),
            }),
            400,
        );
    });

    it("shows days left on a certificate only when the page asks", async () => {
        const x = await open();
        const a = await x.signUp();
        const m = await x.addMonitor(a, { type: "cert", name: "Cert", url: "https://site.test/" });
        x.world.certDays = 41;
        await a.call("/api/uptime/check", { id: m.id });
        const page = await a.call<{ id: string }>("/api/uptime/status-page", {
            slug: "c",
            title: "C",
            groups: [{ name: "G", monitorIds: [m.id] }],
        });
        const days = async () =>
            ((await (await status(x, "c")).json()) as any).groups[0].monitors[0].certDaysLeft;
        expect(await days()).toBeNull();
        await crudOf(a, "status-page").update(page.id, { showCertExpiry: true });
        expect(await days()).toBe(41);
    });
});

suite("page passwords", () => {
    it("lock a page until the password is given, without leaking what is on it", async () => {
        const x = await open();
        const a = await x.signUp();
        const { page } = await pageWith(x, a);
        await expectStatus(
            await a.raw("/api/uptime/set-page-password", { id: page.id, password: "abc" }),
            400,
        );
        expect(
            await a.call("/api/uptime/set-page-password", { id: page.id, password: "hunter22" }),
        ).toEqual({
            locked: true,
        });
        const [row] = await crudOf(a, "status-page").list({
            field: "id",
            op: "eq",
            value: page.id,
        });
        expect(row.locked).toBe(true);
        expect(JSON.stringify(row)).not.toContain("argon");

        const locked = await (await status(x)).text();
        expect(JSON.parse(locked)).toMatchObject({ title: "Acme", locked: true, groups: [] });
        expect(locked).not.toContain("Secret Service Name");
        expect(await (await status(x, "acme", "forged.token")).text()).not.toContain(
            "Secret Service",
        );

        await expectStatus(await unlock(x, "wrong-one"), 403);
        await expectStatus(await unlock(x, "hunter22", "nobody"), 404);
        const { token } = (await (await unlock(x, "hunter22")).json()) as { token: string };
        const open_ = (await (await status(x, "acme", token)).json()) as any;
        expect(open_.locked).toBe(false);
        expect(open_.groups[0].monitors[0].name).toBe("Secret Service Name");

        expect((await a.call("/api/uptime/overview")).monitors).toHaveLength(1);
        await a.call("/api/uptime/set-page-password", { id: page.id, password: "another-one" });
        expect(((await (await status(x, "acme", token)).json()) as any).locked).toBe(true);

        await a.call("/api/uptime/set-page-password", { id: page.id, password: "" });
        expect(((await (await status(x)).json()) as any).locked).toBe(false);
        await expectStatus(await unlock(x, "anything"), 404);
    });

    it("limits wrong tries to a page, whoever makes them", async () => {
        const x = await open();
        const a = await x.signUp();
        const { page } = await pageWith(x, a);
        await a.call("/api/uptime/set-page-password", { id: page.id, password: "hunter22" });
        const statuses: number[] = [];
        // Each guess has an address of its own, so only the page's limit can stop it.
        for (let i = 0; i < 32; i++) {
            const from = { "x-forwarded-for": `198.51.100.${i}` };
            statuses.push((await unlock(x, `guess-${i}`, "acme", from)).status);
        }
        expect(statuses.slice(0, 30).every((s) => s === 403)).toBe(true);
        expect(statuses.slice(30)).toEqual([429, 429]);
        await expectStatus(await unlock(x, "hunter22"), 429);
    });

    it("work on a custom domain's root, and keep the feed closed", async () => {
        const records = new Map<string, string[][]>();
        const x = await open({ txt: async (name) => records.get(name) ?? [] });
        const a = await x.signUp();
        const { page } = await pageWith(x, a);
        const set = await a.call("/api/uptime/set-page-domain", {
            id: page.id,
            domain: "status.acme.com",
        });
        records.set("_wakebird.status.acme.com", [[set.token]]);
        await a.call("/api/uptime/verify-page-domain", { id: page.id });
        const slug = (
            await (await x.send("/api/uptime/instance?host=status.acme.com", "GET")).json()
        ).domainSlug;
        expect(slug).toBe("acme");
        await a.call("/api/uptime/set-page-password", { id: page.id, password: "hunter22" });
        expect(((await (await status(x, slug)).json()) as any).locked).toBe(true);
        const { token } = (await (await unlock(x, "hunter22", slug)).json()) as { token: string };
        expect(((await (await status(x, slug, token)).json()) as any).groups).toHaveLength(1);
        expect((await x.app.handle(new Request("http://status.acme.com/rss"))).status).toBe(404);
        await a.call("/api/uptime/set-page-password", { id: page.id, password: "" });
        const feed = await x.app.handle(new Request("http://status.acme.com/rss"));
        expect(feed.status).toBe(200);
        expect(await feed.text()).toContain("https://status.acme.com");
    });
});

suite("the feed", () => {
    it("lists posts and incidents, escaped, and is closed to locked and unknown pages", async () => {
        const x = await open();
        const a = await x.signUp();
        const { m, page } = await pageWith(x, a);
        await a.call("/api/uptime/status-post", {
            pageId: page.id,
            title: "<b>Down</b> & out",
            body: "We are <investigating>",
            severity: "major",
        });
        x.world.down.add("https://site.test/");
        await a.call("/api/uptime/check", { id: m.id });
        await x.settle();
        const res = await x.send("/status/acme/rss", "GET");
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain("application/rss+xml");
        const text = await res.text();
        expect(text).toContain("&lt;b&gt;Down&lt;/b&gt; &amp; out");
        expect(text).toContain("We are &lt;investigating&gt;");
        expect(text).toContain("Secret Service Name is not responding");
        expect(text).not.toContain("<b>");
        await expectStatus(await x.send("/status/nobody/rss", "GET"), 404);
        await a.call("/api/uptime/set-page-password", { id: page.id, password: "hunter22" });
        await expectStatus(await x.send("/status/acme/rss", "GET"), 404);
    });
});

suite("badges", () => {
    it("exist only for a monitor whose owner turned them on", async () => {
        const x = await open();
        const a = await x.signUp();
        const b = await x.signUp();
        const m = await x.addMonitor(a, { name: "Site", url: "https://site.test/", retries: 0 });
        const badge = (token: string, path = "status.svg") =>
            x.send(`/badge/${token}/${path}`, "GET");
        expect(((await a.call("/api/uptime/overview")).monitors[0] as any).badgeToken).toBe("");
        await expectStatus(await badge("a".repeat(24)), 404);
        await expectStatus(
            await b.raw("/api/uptime/set-monitor-badges", { id: m.id, enabled: true }),
            404,
        );

        const { token } = await a.call<{ token: string }>("/api/uptime/set-monitor-badges", {
            id: m.id,
            enabled: true,
        });
        expect(token).toHaveLength(24);
        expect(
            (await a.call("/api/uptime/set-monitor-badges", { id: m.id, enabled: true })).token,
        ).toBe(token);

        await a.call("/api/uptime/check", { id: m.id });
        const up = await badge(token);
        expect(up.status).toBe(200);
        expect(up.headers.get("content-type")).toContain("image/svg+xml");
        expect(up.headers.get("cache-control")).toContain("max-age=60");
        const svg = await up.text();
        expect(svg).toContain(">Site<");
        expect(svg).toContain(">up<");
        expect(svg).not.toContain("site.test");
        for (const path of [
            "uptime/24h.svg",
            "uptime/7d.svg",
            "uptime/30d.svg",
            "response-time.svg",
        ])
            expect((await badge(token, path)).status).toBe(200);
        expect(await (await badge(token, "uptime/24h.svg")).text()).toContain(">100%<");
        expect(await (await badge(token, "response-time.svg")).text()).toContain(" ms<");
        expect(
            await (await x.send(`/badge/${token}/status.svg?label=%3Cx%3E`, "GET")).text(),
        ).toContain("&lt;x&gt;");
        for (const path of ["nope.svg", "uptime/1y.svg", "status.png", "../status.svg"])
            await expectStatus(await badge(token, path), 404);

        x.world.down.add("https://site.test/");
        await a.call("/api/uptime/check", { id: m.id });
        await x.settle();
        await new Promise((r) => setTimeout(r, 0));
        const again = await a.call<{ token: string }>("/api/uptime/set-monitor-badges", {
            id: m.id,
            enabled: true,
            rotate: true,
        });
        await expectStatus(await badge(token), 404);
        expect(await (await badge(again.token)).text()).toContain(">down<");
        await crudOf(a, "monitor").update(m.id, { paused: true });
        await a.call("/api/uptime/set-monitor-badges", { id: m.id, enabled: false });
        await expectStatus(await badge(again.token), 404);
        const third = await a.call<{ token: string }>("/api/uptime/set-monitor-badges", {
            id: m.id,
            enabled: true,
        });
        expect(await (await badge(third.token)).text()).toContain(">paused<");
    });

    it("show maintenance while a window is on", async () => {
        const x = await open();
        const a = await x.signUp();
        const m = await x.addMonitor(a, { name: "Site", url: "https://site.test/" });
        await a.call("/api/uptime/maintenance", {
            title: "Upgrade",
            startsAt: Date.now() - 1000,
            endsAt: Date.now() + 3_600_000,
            monitorIds: [m.id],
        });
        const { token } = await a.call<{ token: string }>("/api/uptime/set-monitor-badges", {
            id: m.id,
            enabled: true,
        });
        expect(await (await x.send(`/badge/${token}/status.svg`, "GET")).text()).toContain(
            ">maintenance<",
        );
    });
});

suite("search engines", () => {
    it("are told to skip a page that asks, in the header and the document", async () => {
        const dir = mkdtempSync(join(tmpdir(), "uk-static-"));
        writeFileSync(
            join(dir, "index.html"),
            "<html><head><title>x</title></head><body></body></html>",
        );
        const x = await open({ staticDir: dir });
        const a = await x.signUp();
        await pageWith(x, a, { noindex: true });
        await a.call("/api/uptime/status-page", { slug: "open", title: "O", groups: [] });
        const hidden = await x.send("/status/acme", "GET");
        expect(hidden.headers.get("x-robots-tag")).toBe("noindex");
        expect(await hidden.text()).toContain('<meta name="robots" content="noindex" /></head>');
        const shown = await x.send("/status/open", "GET");
        expect(shown.headers.get("x-robots-tag")).toBeNull();
        expect(await shown.text()).not.toContain("robots");
    });

    it("start a page in its theme's colours, so a dark one does not flash light", async () => {
        const dir = mkdtempSync(join(tmpdir(), "uk-static-"));
        writeFileSync(join(dir, "index.html"), "<html><head></head><body></body></html>");
        const x = await open({ staticDir: dir });
        const a = await x.signUp();
        await pageWith(x, a, { design: "midnight", theme: "dark" });
        const html = await (await x.send("/status/acme", "GET")).text();
        expect(html).toContain(DESIGNS.midnight.dark.bg);
        expect(html).not.toContain(DESIGNS.midnight.light.bg);
        expect(await (await x.send("/status/nothing", "GET")).text()).not.toContain("<style>");
    });
});

suite("MCP page settings and badges", () => {
    const rpc = async (
        x: Opened,
        key: string,
        name: string,
        args: Record<string, unknown> = {},
    ) => {
        const response = await x.send(
            "/mcp",
            "POST",
            { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
            { accept: "application/json, text/event-stream", "x-api-key": key },
        );
        const json = (await response.json()) as any;
        return {
            isError: json.result.isError === true,
            data: json.result.isError
                ? json.result.content[0].text
                : JSON.parse(json.result.content[0].text),
        };
    };

    it("sets the look and a write-only password, and gives badge addresses", async () => {
        const x = await open();
        const a = await x.signUp();
        const { key } = await a.call<{ key: string }>("/api/uptime/create-api-key", {
            name: "agent",
            access: "write",
        });
        const m = await x.addMonitor(a, { name: "Site", url: "https://site.test/" });
        expect(
            (await rpc(x, key, "create_status_page", { title: "T", password: "abc" })).isError,
        ).toBe(true);
        expect(await crudOf(a, "status-page").list()).toHaveLength(0);
        const made = await rpc(x, key, "create_status_page", {
            title: "T",
            slug: "t",
            monitorIds: [m.id],
            theme: "light",
            footer: "hi",
            password: "hunter22",
        });
        expect(made.data).toMatchObject({ ok: true, slug: "t" });
        const [row] = await crudOf(a, "status-page").list();
        expect(row).toMatchObject({ theme: "light", footer: "hi", locked: true });
        expect(((await (await status(x, "t")).json()) as any).locked).toBe(true);
        expect(
            (await rpc(x, key, "get_status_page", { slug: "t" })).data.groups[0].monitors[0].name,
        ).toBe("Site");
        expect(
            (await rpc(x, key, "update_status_page", { slug: "t", password: "", noindex: true }))
                .data.ok,
        ).toBe(true);
        expect(((await (await status(x, "t")).json()) as any).locked).toBe(false);
        expect(
            (await rpc(x, key, "update_status_page", { slug: "t", logoUrl: "http://x.test/a.png" }))
                .isError,
        ).toBe(true);

        // "Make our status page dark and orange."
        expect(
            (
                await rpc(x, key, "update_status_page", {
                    slug: "t",
                    theme: "dark",
                    design: "ribbon",
                    brandColor: "#ea580c",
                })
            ).data.ok,
        ).toBe(true);
        expect((await rpc(x, key, "get_status_page", { slug: "t" })).data).toMatchObject({
            theme: "dark",
            design: "ribbon",
            brandColor: "#ea580c",
            corners: "default",
        });
        const unknown = await rpc(x, key, "update_status_page", { slug: "t", design: "neon" });
        expect(unknown.isError).toBe(true);
        for (const design of DESIGN_IDS) expect(unknown.data).toContain(design);
        const none = await rpc(x, key, "update_status_page", { slug: "t", design: null });
        expect(none.isError).toBe(true);
        expect(none.data).toContain(DESIGN_IDS.join(", "));
        const image = await rpc(x, key, "update_status_page", { slug: "t", headerUrl: "http://x" });
        expect(image.data).toContain("an https address of an image");
        const colour = await rpc(x, key, "update_status_page", { slug: "t", brandColor: "orange" });
        expect(colour).toMatchObject({ isError: true });
        expect(colour.data).toContain("hex");

        expect((await rpc(x, key, "get_monitor", { id: m.id })).data.badges).toBeNull();
        const on = await rpc(x, key, "set_monitor_badges", { id: m.id, enabled: true });
        expect(on.data.badges.status).toMatch(
            /^http:\/\/localhost:5179\/badge\/[\w-]{24}\/status\.svg$/,
        );
        expect((await rpc(x, key, "get_monitor", { id: m.id })).data.badges).toEqual(
            on.data.badges,
        );
        expect((await x.send(new URL(on.data.badges.status).pathname, "GET")).status).toBe(200);
    });
});
