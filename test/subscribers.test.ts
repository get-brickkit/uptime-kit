import { describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { clientIp } from "../src/client-ip";
import { Mailer, NotifyFailed, type Mail } from "../src/notify";
import { unlockToken } from "../src/pages";
import { notificationLog, outbox, statusSubscribers } from "../src/schema";
import {
    CONFIRM_TTL_MS,
    RESEND_MS,
    confirmToken,
    normalizeEmail,
    subscriberMail,
} from "../src/subscribers";
import { csvOf } from "../web/shared/csv";
import { hasDatabase } from "./db";
import { crudOf, expectStatus, open as openApp, type Account } from "./helpers";

const suite = describe.skipIf(!hasDatabase);
const SECRET = "x".repeat(40);

const fakeMailer = () => {
    const sent: Mail[] = [];
    const bad = new Set<string>();
    let gate: Promise<void> | undefined;
    let open: (() => void) | undefined;
    return {
        sent,
        bad,
        hold: () => void (gate = new Promise((resolve) => (open = resolve))),
        release: () => {
            gate = undefined;
            open?.();
        },
        layer: Layer.succeed(Mailer, {
            send: (mail) =>
                Effect.promise(async () => gate).pipe(
                    Effect.flatMap(() =>
                        bad.has(mail.to)
                            ? Effect.fail(
                                  new NotifyFailed({ reason: `550 no such user ${mail.to}` }),
                              )
                            : Effect.sync(() => void sent.push(mail)),
                    ),
                ),
        }),
    };
};

async function setup(
    page: Record<string, unknown> = {},
    options: Parameters<typeof openApp>[0] = {},
) {
    const mail = fakeMailer();
    const x = await openApp({ mailer: mail.layer, ...options });
    const owner = await x.signUp("owner@example.com");
    const monitor = await x.addMonitor(owner, {
        name: "API",
        url: "https://site.test/",
        retries: 0,
    });
    const made = await owner.call<{ id: string }>("/api/uptime/status-page", {
        slug: "acme",
        title: "Acme",
        groups: [{ name: "Core", monitorIds: [monitor.id] }],
        emailUpdates: "all",
        ...page,
    });
    const subscribe = (email: string, extra: Record<string, unknown> = {}) =>
        x.send("/api/uptime/subscribe", "POST", { slug: "acme", email, ...extra });
    const linkIn = (m: Mail, what: "confirm" | "unsubscribe") =>
        new URL(new RegExp(`http\\S+/subscription/${what}\\S+`).exec(m.text)![0]);
    const visit = (url: URL, method = "GET", body?: string) =>
        x.app.handle(
            new Request(`http://localhost${url.pathname}${url.search}`, {
                method,
                ...(body === undefined
                    ? {}
                    : {
                          body,
                          headers: { "content-type": "application/x-www-form-urlencoded" },
                      }),
            }),
        );
    const to = (email: string) => mail.sent.filter((m) => m.to === email);
    const confirmed = async (email: string) => {
        await expectStatus(await subscribe(email), 200);
        await x.settle();
        await expectStatus(await visit(linkIn(to(email).at(-1)!, "confirm"), "POST"), 200);
        mail.sent.length = 0;
    };
    const rows = (): Promise<(typeof statusSubscribers.$inferSelect)[]> =>
        x.db.select().from(statusSubscribers);
    const post = async (data: Record<string, unknown>) => {
        const made2 = await owner.call<{ id: string }>("/api/uptime/status-post", {
            pageId: made.id,
            title: "Slow API",
            ...data,
        });
        await x.settle();
        return made2;
    };
    const edit = async (id: string, data: Record<string, unknown>) => {
        await expectStatus(await crudOf(owner, "status-post").update(id, data), 200);
        await x.settle();
    };
    /** Takes the monitor down or brings it back, far enough ahead of the last check to be due. */
    let clock = Date.now();
    const check = async (down: boolean) => {
        if (down) x.world.down.add("https://site.test/");
        else x.world.down.delete("https://site.test/");
        await x.checkDue((clock += 3_600_000));
        await x.settle();
    };
    const age = (ms: number) => x.db.update(statusSubscribers).set({ mailedAt: Date.now() - ms });
    return {
        x,
        owner,
        monitor,
        page: made,
        mail,
        subscribe,
        visit,
        linkIn,
        to,
        confirmed,
        rows,
        post,
        edit,
        check,
        age,
    };
}

describe("subscriber mail", () => {
    it("takes one address at a time", () => {
        expect(normalizeEmail("  Ann@Example.COM ")).toBe("ann@example.com");
        expect(normalizeEmail("a+b'c@sub.example.co.uk")).toBe("a+b'c@sub.example.co.uk");
        for (const bad of [
            "a@b",
            "a@@b.com",
            "a@b.com,c@d.com",
            "a@b.com; c@d.com",
            "Ann <a@b.com>",
            "a@b.com\r\nBcc: c@d.com",
            "a\u0000@b.com",
            "group:a@b.com",
            `${"a".repeat(65)}@b.com`,
            `a@${"b".repeat(260)}.com`,
        ])
            expect(normalizeEmail(bad)).toBeNull();
    });

    it("keeps the page's title on one line of the subject, and says nothing of a locked page", () => {
        const base = {
            to: "a@b.com",
            id: "i",
            secret: SECRET,
            baseURL: "https://up.test",
            update: { title: "API is down", detail: "secret detail" },
        };
        const open = subscriberMail({
            ...base,
            page: {
                title: "Acme\r\nBcc: x@evil.test",
                link: "https://up.test/status/a",
                locked: false,
            },
        });
        expect(open.subject).toBe("Acme Bcc: x@evil.test: API is down");
        expect(open.text).toContain("secret detail");
        const locked = subscriberMail({
            ...base,
            page: { title: "Acme", link: "https://up.test/status/a", locked: true },
        });
        expect(locked.subject).toBe("Acme: there is an update");
        expect(locked.text).not.toMatch(/API|secret detail/);
        expect(locked.text).toContain("https://up.test/status/a");
        expect(locked.headers!["List-Unsubscribe"]).toMatch(
            /^<https:\/\/up\.test\/subscription\/unsubscribe\?token=i\.[\w-]+>$/,
        );
        expect(locked.headers!["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    });

    it("exports cells a spreadsheet will not run", () => {
        expect(
            csvOf([
                ["email", "since"],
                ["=1+1@b.com", 'a"b,c'],
            ]),
        ).toBe('email,since\r\n\'=1+1@b.com,"a""b,c"\r\n');
    });
});

suite("subscribing", () => {
    it("is off by default and needs a mail server to turn on", async () => {
        const x = await openApp({ edition: "self-hosted" });
        const email = "boss@example.com";
        const { bootstrapAdmin } = await import("../src/bootstrap");
        process.env.ADMIN_EMAIL = email;
        process.env.ADMIN_PASSWORD = "correct horse battery";
        try {
            await bootstrapAdmin(x.auth, x.db);
        } finally {
            delete process.env.ADMIN_EMAIL;
            delete process.env.ADMIN_PASSWORD;
        }
        const owner = await x.signIn(email, "correct horse battery");
        const pages = crudOf(owner, "status-page");
        const base = { title: "Acme", groups: [] };
        const refused = await pages.create({ ...base, slug: "acme", emailUpdates: "all" });
        await expectStatus(refused, 400);
        expect(await refused.text()).toContain("Settings, Mail server");
        const made = await owner.call<{ id: string }>("/api/uptime/status-page", {
            ...base,
            slug: "acme",
        });
        const [row] = await pages.list();
        expect(row.emailUpdates).toBe("off");
        await expectStatus(await pages.update(made.id, { emailUpdates: "posts" }), 400);
        await expectStatus(await pages.update(made.id, { emailUpdates: "off" }), 200);
        await expectStatus(
            await x.send("/api/uptime/subscribe", "POST", { slug: "acme", email: "a@b.com" }),
            404,
        );
        expect((await owner.call<{ mail: boolean }>("/api/uptime/workspace")).mail).toBe(false);
    });

    it("mails a confirm link, and nothing else until its owner presses the button", async () => {
        const t = await setup();
        const first = await t.subscribe("Ann@Example.com");
        await expectStatus(first, 200);
        await t.x.settle();
        const [confirm] = t.to("ann@example.com");
        expect(confirm!.subject).toBe("Confirm updates from Acme");
        expect(confirm!.text).toContain("http://localhost:5179/status/acme");

        await t.post({});
        await t.check(true);
        expect(t.mail.sent.filter((m) => m.to === "ann@example.com")).toHaveLength(1);

        const link = t.linkIn(confirm!, "confirm");
        const shown = await t.visit(link);
        expect(shown.status).toBe(200);
        expect(await shown.text()).toContain('<form method="post">');
        expect((await t.rows())[0]!.confirmedAt).toBeNull();
        await expectStatus(await t.visit(link, "POST"), 200);
        expect((await t.rows())[0]!.confirmedAt).not.toBeNull();
        await expectStatus(await t.visit(link, "POST"), 200);

        const again = await t.subscribe("ann@example.com");
        const other = await t.subscribe("new@example.com");
        expect(await again.text()).toBe(await other.text());
        expect(again.status).toBe(other.status);
        await t.x.settle();
        expect(t.to("ann@example.com")).toHaveLength(1);
    });

    it("mails a pending address once in 10 minutes and three times in 48 hours", async () => {
        const t = await setup();
        const ask = async () => {
            await expectStatus(await t.subscribe("ann@example.com"), 200);
            await t.x.settle();
            return t.to("ann@example.com").length;
        };
        expect(await ask()).toBe(1);
        expect(await ask()).toBe(1);
        await t.age(RESEND_MS + 1000);
        expect(await ask()).toBe(2);
        await t.age(RESEND_MS + 1000);
        expect(await ask()).toBe(3);
        await t.age(RESEND_MS + 1000);
        expect(await ask()).toBe(3);
        expect(await t.rows()).toHaveLength(1);
        // The five an hour for one address are used up: the next is refused, known or not.
        await expectStatus(await t.subscribe("ann@example.com"), 429);
    });

    it("starts over after 48 hours, and refuses an old or altered link", async () => {
        const t = await setup();
        await t.subscribe("ann@example.com");
        await t.x.settle();
        const [row] = await t.rows();
        const old = new URL(
            `http://x/subscription/confirm?token=${confirmToken(SECRET, row!.id, Date.now() - CONFIRM_TTL_MS - 1)}`,
        );
        await expectStatus(await t.visit(old, "POST"), 404);
        const good = t.linkIn(t.mail.sent[0]!, "confirm");
        const altered = new URL(good);
        altered.searchParams.set("token", `${good.searchParams.get("token")}x`);
        await expectStatus(await t.visit(altered, "POST"), 404);
        const unsubscribe = t.linkIn(t.mail.sent[0]!, "unsubscribe");
        const crossed = new URL(good);
        crossed.searchParams.set("token", unsubscribe.searchParams.get("token")!);
        await expectStatus(await t.visit(crossed, "POST"), 404);
        expect((await t.rows())[0]!.confirmedAt).toBeNull();

        await t.x.db.update(statusSubscribers).set({ mails: 3 });
        await t.age(CONFIRM_TTL_MS + 1000);
        await t.subscribe("ann@example.com");
        await t.x.settle();
        expect((await t.rows())[0]!.mails).toBe(1);
        expect(t.mail.sent).toHaveLength(2);
    });

    it("drops addresses nobody confirmed after 48 hours", async () => {
        const t = await setup();
        await t.confirmed("kept@example.com");
        await t.subscribe("stale@example.com");
        await t.age(CONFIRM_TTL_MS + 1000);
        const { Checks } = await import("../src/services/uptime/context");
        await t.x.app.runPromise(Effect.flatMap(Checks, (checks) => checks.prune()));
        expect((await t.rows()).map((r) => r.email)).toEqual(["kept@example.com"]);
    });

    it("limits a visitor, then the page", async () => {
        const t = await setup({}, { clientIp });
        const from = (ip: string, email: string) =>
            t.x.send(
                "/api/uptime/subscribe",
                "POST",
                { slug: "acme", email },
                { "x-forwarded-for": ip },
            );
        for (let i = 0; i < 5; i++)
            await expectStatus(await from("203.0.113.1", `a${i}@example.com`), 200);
        await expectStatus(await from("203.0.113.1", "a9@example.com"), 429);
        for (let i = 5; i < 50; i++)
            await expectStatus(
                await from(`203.0.113.${10 + Math.floor(i / 5)}`, `a${i}@example.com`),
                200,
            );
        await expectStatus(await from("203.0.113.99", "last@example.com"), 429);
    });

    it("asks a locked page's password first, and its mails tell only that there is news", async () => {
        const t = await setup();
        await t.owner.call("/api/uptime/set-page-password", {
            id: t.page.id,
            password: "open sesame",
        });
        const hidden = await t.x.send("/api/uptime/public-status?slug=acme", "GET");
        expect(((await hidden.json()) as any).subscribe).toBe(false);
        await expectStatus(await t.subscribe("ann@example.com"), 403);
        const { token } = (await (
            await t.x.send("/api/uptime/unlock-page", "POST", {
                slug: "acme",
                password: "open sesame",
            })
        ).json()) as { token: string };
        await expectStatus(
            await t.subscribe("ann@example.com", {
                token: unlockToken(SECRET, { id: t.page.id, passwordHash: "other" }),
            }),
            403,
        );
        await expectStatus(await t.subscribe("ann@example.com", { token }), 200);
        await t.x.settle();
        await t.visit(t.linkIn(t.mail.sent[0]!, "confirm"), "POST");
        t.mail.sent.length = 0;
        await t.post({ body: "database password leaked" });
        await t.check(true);
        expect(t.mail.sent.map((m) => m.subject)).toEqual([
            "Acme: there is an update",
            "Acme: there is an update",
        ]);
        for (const m of t.mail.sent) expect(m.text).not.toMatch(/Slow API|leaked|is down/);
    });
});

suite("updates by email", () => {
    it("mails posts when they are published, updated and resolved", async () => {
        const t = await setup();
        await t.confirmed("ann@example.com");
        const post = await t.post({ body: "Looking into it" });
        await t.edit(post.id, { body: "Found it" });
        await t.edit(post.id, { body: "Found it" });
        await t.edit(post.id, { resolved: true });
        expect(t.mail.sent.map((m) => m.subject)).toEqual([
            "Acme: New update: Slow API",
            "Acme: Updated: Slow API",
            "Acme: Resolved: Slow API",
        ]);
        expect(t.mail.sent[0]!.text).toContain("Looking into it");
        expect(t.mail.sent[0]!.text).toContain("http://localhost:5179/status/acme");
        expect(t.mail.sent[0]!.headers!["List-Unsubscribe"]).toContain("/subscription/unsubscribe");
    });

    it("mails an outage and its end, but not during maintenance", async () => {
        const t = await setup();
        await t.confirmed("ann@example.com");
        await t.check(true);
        await t.check(true);
        await t.check(false);
        expect(t.mail.sent.map((m) => m.subject)).toEqual([
            "Acme: API is down",
            "Acme: API is back up",
        ]);
        expect(t.mail.sent[0]!.text).not.toContain("connection refused");

        t.mail.sent.length = 0;
        await t.owner.call("/api/uptime/maintenance", {
            title: "Upgrade",
            kind: "manual",
            monitorIds: [t.monitor.id],
        });
        await t.check(true);
        await t.check(false);
        expect(t.mail.sent).toEqual([]);
    });

    it("sends only posts when asked, nothing when off, and nothing for other monitors", async () => {
        const t = await setup({ emailUpdates: "posts" });
        await t.confirmed("ann@example.com");
        await t.check(true);
        expect(t.mail.sent).toEqual([]);
        await t.post({});
        expect(t.mail.sent).toHaveLength(1);

        const pages = crudOf(t.owner, "status-page");
        await pages.update(t.page.id, { emailUpdates: "off" });
        await t.post({});
        expect(t.mail.sent).toHaveLength(1);
        await expectStatus(await t.subscribe("b@example.com"), 404);

        await pages.update(t.page.id, { emailUpdates: "all", groups: [] });
        await t.check(false);
        expect(t.mail.sent).toHaveLength(1);
    });

    it("links the verified domain of the page", async () => {
        const t = await setup();
        await t.confirmed("ann@example.com");
        const { statusPages } = await import("../src/schema");
        await t.x.db
            .update(statusPages)
            .set({ domain: "status.acme.test", domainVerifiedAt: Date.now() });
        await t.post({});
        expect(t.mail.sent[0]!.text).toContain("Status page: https://status.acme.test\n");
        expect(t.mail.sent[0]!.text).toContain("http://localhost:5179/subscription/unsubscribe");
    });

    it("unsubscribes by POST only, the one-click kind included", async () => {
        const t = await setup();
        await t.confirmed("ann@example.com");
        await t.post({});
        const link = t.linkIn(t.mail.sent[0]!, "unsubscribe");
        expect(t.mail.sent[0]!.headers!["List-Unsubscribe"]).toBe(`<${link.href}>`);
        const shown = await t.visit(link);
        expect(await shown.text()).toContain(">Unsubscribe</button>");
        expect(await t.rows()).toHaveLength(1);
        await expectStatus(await t.visit(link, "POST", "List-Unsubscribe=One-Click"), 200);
        expect(await t.rows()).toHaveLength(0);
        await expectStatus(await t.visit(link, "POST", "List-Unsubscribe=One-Click"), 200);
        await t.post({});
        expect(t.mail.sent).toHaveLength(1);
    });

    it("keeps one bad address to itself, and never mails anyone twice", async () => {
        const t = await setup();
        for (const email of ["a@example.com", "bad@example.com", "c@example.com"])
            await t.confirmed(email);
        t.mail.bad.add("bad@example.com");
        await t.post({});
        expect(t.mail.sent.map((m) => m.to).sort()).toEqual(["a@example.com", "c@example.com"]);
        const dead = ((await t.x.rows(outbox)) as { status: string }[]).filter(
            (r) => r.status === "dead",
        );
        expect(dead).toHaveLength(1);
        expect(JSON.stringify(dead)).not.toContain("bad@example.com");

        // The fan-out runs again, as after a crash before it was marked done.
        await t.x.db
            .update(outbox)
            .set({ status: "pending", attempts: 0, availableAt: new Date(0), claimedAt: null })
            .where(eq(outbox.listener, "announce-subscribers"));
        await t.x.settle();
        expect(t.mail.sent).toHaveLength(2);
        expect(((await t.x.rows(notificationLog)) as unknown[]).length).toBe(1);
    });

    it("alerts the team while a thousand mails wait", async () => {
        const t = await setup({}, { dispatch: { intervalMs: 20 } });
        const channel = await t.owner.call<{ id: string }>("/api/uptime/channel", {
            name: "hook",
            kind: "webhook",
            config: { url: "https://hooks.test/a" },
        });
        await crudOf(t.owner, "monitor").update(t.monitor.id, { channelIds: [channel.id] });
        await t.x.db.insert(statusSubscribers).values(
            Array.from({ length: 1000 }, (_, i) => ({
                orgId: t.owner.orgId,
                pageId: t.page.id,
                email: `s${i}@example.com`,
                confirmedAt: Date.now(),
            })),
        );
        const until = async (done: () => boolean) => {
            for (let i = 0; i < 1000 && !done(); i++) await Bun.sleep(10);
            expect(done()).toBe(true);
        };
        t.mail.hold();
        try {
            await crudOf(t.owner, "status-post").create({ pageId: t.page.id, title: "Big news" });
            for (let i = 0; i < 500; i++) {
                if (((await t.x.rows(outbox)) as unknown[]).length > 1000) break;
                await Bun.sleep(10);
            }
            t.x.world.down.add("https://site.test/");
            await t.x.checkDue(Date.now() + 3_600_000);
            await until(() => t.x.notifier.sent.length === 1);
            expect(t.mail.sent).toHaveLength(0);
        } finally {
            t.mail.release();
        }
        await until(() => t.mail.sent.length >= 2000);
        expect(new Set(t.mail.sent.map((m) => `${m.to} ${m.subject}`)).size).toBe(2000);
    }, 120_000);
});

suite("subscribers in the app and for agents", () => {
    type List = { confirmed: number; pending: number; items: { id: string; email: string }[] };
    const list = (who: Account, pageId: string) =>
        who.call<List>(`/api/uptime/subscribers?pageId=${pageId}`);

    it("shows addresses to owners and admins, a count to members, nothing to other teams", async () => {
        const t = await setup();
        await t.confirmed("ann@example.com");
        await t.subscribe("pending@example.com");
        const seen = await list(t.owner, t.page.id);
        expect(seen).toMatchObject({ confirmed: 1, pending: 1 });
        expect(seen.items.map((i) => i.email)).toEqual(["ann@example.com", "pending@example.com"]);

        const member = await t.x.signUp("member@example.com");
        const sent = await t.owner.call<{ id: string }>("/api/auth/organization/invite-member", {
            email: member.email,
            role: "member",
            organizationId: t.owner.orgId,
        });
        await expectStatus(
            await member.raw("/api/auth/organization/accept-invitation", { invitationId: sent.id }),
            200,
        );
        await expectStatus(
            await member.raw("/api/auth/organization/set-active", {
                organizationId: t.owner.orgId,
            }),
            200,
        );
        const stranger = await t.x.signUp("stranger@example.com");
        const [ann] = seen.items;
        // The session cookie carries the active team, so sign in again to read it.
        const joined = await t.x.signIn(member.email, "correct horse battery");
        await joined.raw("/api/auth/organization/set-active", { organizationId: t.owner.orgId });
        expect(await list(joined, t.page.id)).toEqual({ confirmed: 1, pending: 1, items: null! });
        await expectStatus(await joined.raw("/api/uptime/remove-subscriber", { id: ann!.id }), 403);
        await expectStatus(await stranger.raw(`/api/uptime/subscribers?pageId=${t.page.id}`), 404);
        await expectStatus(
            await stranger.raw("/api/uptime/remove-subscriber", { id: ann!.id }),
            404,
        );
        await expectStatus(await t.x.send("/api/uptime/subscribers?pageId=x", "GET"), 401);

        await expectStatus(
            await t.owner.raw("/api/uptime/remove-subscriber", { id: ann!.id }),
            200,
        );
        expect((await t.rows()).map((r) => r.email)).toEqual(["pending@example.com"]);
        await crudOf(t.owner, "status-page").remove(t.page.id);
        expect(await t.rows()).toEqual([]);
    });

    it("lets an agent turn it on and off and read the count, never an address", async () => {
        const t = await setup();
        await t.confirmed("ann@example.com");
        const { key } = await t.owner.call<{ key: string }>("/api/uptime/create-api-key", {
            name: "agent",
            access: "write",
        });
        const mcp = async (method: string, params: unknown) =>
            (
                await t.x.send(
                    "/mcp",
                    "POST",
                    { jsonrpc: "2.0", id: 1, method, params },
                    { accept: "application/json, text/event-stream", "x-api-key": key },
                )
            ).text();
        const call = (name: string, args: unknown) => mcp("tools/call", { name, arguments: args });
        const tools = await mcp("tools/list", {});
        expect(tools).toContain("emailUpdates");
        expect(tools).not.toMatch(/remove_?subscriber|"name":"subscribers?"/i);

        const read = async () => {
            const json = JSON.parse(await call("get_status_page", { slug: "acme" }));
            return JSON.parse(json.result.content[0].text);
        };
        expect(await read()).toMatchObject({ emailUpdates: "all", subscribers: 1 });
        await call("update_status_page", { slug: "acme", emailUpdates: "off" });
        expect(await read()).toMatchObject({ emailUpdates: "off", subscribers: 1 });
        await call("update_status_page", { slug: "acme", emailUpdates: "posts" });
        expect(await read()).toMatchObject({ emailUpdates: "posts" });

        const rest = await t.x.send("/api/v1/status-pages", "GET", undefined, {
            "x-api-key": key,
        });
        const body = (await rest.text()) + JSON.stringify(await read());
        expect(body).toContain('"subscribers":1');
        expect(body).not.toContain("ann@example.com");
    });
});
