import { describe, expect, it, spyOn } from "bun:test";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import nodemailer from "nodemailer";
import postgres from "postgres";
import { clientIp } from "../src/client-ip";
import { createMailer, encryptSecret } from "../src/mail";
import { Mailer, NotifyFailed, type Mail } from "../src/notify";
import { unlockToken } from "../src/pages";
import {
    instanceSettings,
    notificationLog,
    outbox,
    statusPages,
    statusSubscribers,
} from "../src/schema";
import {
    CONFIRM_TTL_MS,
    RESEND_MS,
    confirmToken,
    normalizeEmail,
    subscriberMail,
} from "../src/subscribers";
import { csvOf } from "../web/shared/csv";
import { describeDatabase, TEST_DATABASE_URL } from "./db";
import { crudOf, expectStatus, fakeNet, open as openApp, type Account } from "./helpers";

const suite = describeDatabase;
const SECRET = "x".repeat(40);

const SPELLINGS = [
    "example.com",
    "EXAMPLE.com",
    "\uff45xample.com",
    "\u{1d41e}xample.com",
    "ex\uff41mple.com",
    "example.\uff43om",
    "\u24d4xample.com",
];

const setEnv = (values: Record<string, string>) => {
    const before = Object.keys(values).map((name) => [name, process.env[name]] as const);
    Object.assign(process.env, values);
    return () => {
        for (const [name, value] of before)
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
    };
};

const fakeMailer = () => {
    const sent: Mail[] = [];
    const bad = new Set<string>();
    let gate: Promise<void> | undefined;
    let open: (() => void) | undefined;
    const outage = { sends: 0 };
    return {
        sent,
        bad,
        outage,
        hold: () => void (gate = new Promise((resolve) => (open = resolve))),
        release: () => {
            gate = undefined;
            open?.();
        },
        layer: Layer.succeed(Mailer, {
            send: (mail) =>
                Effect.promise(async () => gate).pipe(
                    Effect.flatMap(() =>
                        outage.sends-- > 0 || bad.has(mail.to)
                            ? Effect.fail(
                                  new NotifyFailed({ reason: `550 no such user ${mail.to}` }),
                              )
                            : Effect.sync(() => void sent.push(mail)),
                    ),
                ),
        }),
    };
};

/** A mail server that takes the whole message, then answers its end after `delay` ms, or never (-1). */
async function slowSmtp(shorter = 100) {
    const got: string[] = [];
    const answer = {
        delay: 0,
        final: "250 ok",
        silentAt: "",
        /** What it says to a command, by its first four letters, in place of "ok". */
        says: {} as Record<string, string>,
    };
    const asked: string[] = [];
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
        sockets.add(socket);
        let buffer = "";
        let body = false;
        const say = (line: string) => void (socket.destroyed || socket.write(`${line}\r\n`));
        socket.on("error", () => {});
        socket.on("data", (chunk) => {
            buffer += chunk;
            if (body) {
                if (!buffer.endsWith("\r\n.\r\n")) return;
                got.push(buffer);
                buffer = "";
                body = false;
                if (answer.delay >= 0) setTimeout(say, answer.delay, answer.final);
                return;
            }
            for (let end; (end = buffer.indexOf("\r\n")) >= 0;) {
                const verb = buffer.slice(0, 4).toUpperCase();
                buffer = buffer.slice(end + 2);
                asked.push(verb);
                if (verb === answer.silentAt) continue;
                const usual = verb === "DATA" ? "354 go" : verb === "QUIT" ? "221 bye" : "250 ok";
                const said = answer.says[verb] ?? usual;
                body = said.startsWith("354");
                say(said);
            }
        });
        say("220 sink");
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const env = {
        SMTP_URL: `smtp://user:pass@127.0.0.1:${(server.address() as AddressInfo).port}`,
        MAIL_FROM: "status@acme.test",
    };
    const mailer = createMailer({
        db: null,
        secret: SECRET,
        net: fakeNet({}, () => true),
        selfHosted: false,
        env,
        // Every wait for the server, a hundred times shorter.
        createTransport: ((options: { socketTimeout: number }) =>
            nodemailer.createTransport({
                ...options,
                socketTimeout: options.socketTimeout / shorter,
            })) as unknown as typeof nodemailer.createTransport,
    });
    const close = () => {
        for (const socket of sockets) socket.destroy();
        server.close();
    };
    return { got, asked, answer, env, mailer, close };
}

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
    // Each request is a visitor of its own, so a limit met here is the page's or the address's, not the visitor's.
    let visitor = 0;
    const subscribe = (email: string, extra: Record<string, unknown> = {}) =>
        x.send(
            "/api/uptime/subscribe",
            "POST",
            { slug: "acme", email, ...extra },
            { "x-forwarded-for": `198.51.100.${++visitor}` },
        );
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
    /** A confirmed subscriber, without the mail that confirms it. */
    const insert = (email: string) =>
        x.db
            .insert(statusSubscribers)
            .values({ orgId: owner.orgId, pageId: made.id, email, confirmedAt: Date.now() });
    const mails = async () =>
        ((await x.rows(outbox)) as (typeof outbox.$inferSelect)[]).filter(
            (r) => r.listener === "mail-subscriber",
        );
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
        insert,
        mails,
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

    it("reads every spelling of a domain as the one the mail goes to", () => {
        for (const domain of SPELLINGS)
            expect(normalizeEmail(`victim@${domain}`)).toBe("victim@example.com");
        expect(normalizeEmail("a@bücher.de")).toBe("a@xn--bcher-kva.de");
        for (const bad of ["a@example.com/x.y", "a@%65xample.com", "a@exa\u00admple.com"])
            expect(normalizeEmail(bad)).toBeNull();
    });

    it("waits for a slow answer, and tells a mail that may have left from one that did not", async () => {
        const sink = await slowSmtp();
        const send = (once: boolean) =>
            Effect.runPromise(
                Effect.gen(function* () {
                    yield* (yield* Mailer).send({
                        to: "a@b.com",
                        subject: "s",
                        text: "t",
                        once,
                    });
                    return "sent" as const;
                }).pipe(
                    Effect.catch((e) => Effect.succeed(e.maybeSent ? "maybe" : "retry")),
                    Effect.provide(sink.mailer.layer),
                ),
            );
        try {
            sink.answer.delay = 600;
            expect(await send(true)).toBe("sent");
            sink.answer.delay = -1;
            expect(await send(true)).toBe("maybe");
            // A team alert is worth hearing twice: it is always retried.
            expect(await send(false)).toBe("retry");
            sink.answer.delay = 0;
            sink.answer.final = "451 try later";
            expect(await send(true)).toBe("retry");
            sink.answer.silentAt = "RCPT";
            expect(await send(true)).toBe("retry");
        } finally {
            sink.close();
        }
    }, 30_000);

    it("lets a team alert that was handed over finish while the app stops, and starts no other", async () => {
        const sink = await slowSmtp(1);
        const alert = () =>
            Effect.runPromise(
                Effect.gen(function* () {
                    yield* (yield* Mailer).send({ to: "a@b.com", subject: "s", text: "t" });
                    return "sent";
                }).pipe(
                    Effect.catch((e) => Effect.succeed(e.reason)),
                    Effect.provide(sink.mailer.layer),
                ),
            );
        try {
            sink.answer.delay = 4_000;
            const first = alert();
            while (sink.got.length === 0) await Bun.sleep(10);
            sink.mailer.stop();
            expect(await first).toBe("sent");
            expect(await alert()).toBe("the app stopped before the mail server answered");
            expect(sink.got).toHaveLength(1);
        } finally {
            sink.close();
        }
    }, 30_000);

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
        expect(await refused.text()).toContain("Settings, Mail");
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

    it("takes nobody in while MAIL_FROM is missing", async () => {
        const restore = setEnv({ SMTP_URL: "smtp://127.0.0.1:1", MAIL_FROM: "" });
        try {
            const x = await openApp();
            const owner = await x.signUp();
            const page = { slug: "acme", title: "Acme", groups: [] };
            const { id } = await owner.call<{ id: string }>("/api/uptime/status-page", page);
            const on = await crudOf(owner, "status-page").update(id, { emailUpdates: "all" });
            await expectStatus(on, 400);
            // Turned on while mail worked.
            await x.db.update(statusPages).set({ emailUpdates: "all" });
            const seen = await x.send("/api/uptime/public-status?slug=acme", "GET");
            expect(((await seen.json()) as { subscribe: boolean }).subscribe).toBe(false);
            const asked = { slug: "acme", email: "a@b.com" };
            await expectStatus(await x.send("/api/uptime/subscribe", "POST", asked), 404);
            expect(await x.rows(statusSubscribers)).toEqual([]);
            expect((await owner.call<{ mail: boolean }>("/api/uptime/workspace")).mail).toBe(false);
        } finally {
            restore();
        }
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

    it("mails an address once when people ask for it at the same moment", async () => {
        const t = await setup({}, { maxConnections: 4 });
        const holder = postgres(TEST_DATABASE_URL!, { max: 1 });
        const watcher = postgres(TEST_DATABASE_URL!, { max: 1 });
        const asked: Promise<Response>[] = [];
        try {
            // The table can be read and not written, so each has read all it wants to before any of them writes.
            await holder.begin(async (sql) => {
                await sql`LOCK TABLE status_subscribers IN SHARE MODE`;
                for (let i = 0; i < 3; i++) asked.push(t.subscribe("ann@example.com"));
                for (const end = Date.now() + 20_000; ;) {
                    const [row] = await watcher`
                        SELECT count(*)::int AS waiting FROM pg_stat_activity
                        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
                    if (row!.waiting === asked.length) break;
                    if (Date.now() > end) throw new Error("the requests never reached the table");
                    await Bun.sleep(10);
                }
            });
            for (const answer of await Promise.all(asked)) await expectStatus(answer, 200);
        } finally {
            await holder.end();
            await watcher.end();
        }
        await t.x.settle();
        expect(t.to("ann@example.com")).toHaveLength(1);
    });

    it("writes no address or link to the log once the mail server is gone", async () => {
        const logged: string[] = [];
        const restore = setEnv({ SMTP_URL: "", MAIL_FROM: "" });
        const spies = (["log", "info", "warn", "error"] as const).map((level) =>
            spyOn(console, level).mockImplementation(
                (...args) => void logged.push(args.map(String).join(" ")),
            ),
        );
        try {
            const x = await openApp();
            const owner = await x.signUp();
            const page = { slug: "acme", title: "Acme", groups: [] };
            const { id } = await owner.call<{ id: string }>("/api/uptime/status-page", page);
            await x.db.update(statusPages).set({ emailUpdates: "all" });
            await x.db.insert(statusSubscribers).values({
                orgId: owner.orgId,
                pageId: id,
                email: "ann@example.com",
                confirmedAt: Date.now(),
            });
            await owner.call("/api/uptime/status-post", { pageId: id, title: "Slow API" });
            await x.settle();
            const sent = ((await x.rows(outbox)) as (typeof outbox.$inferSelect)[]).filter(
                (r) => r.listener === "mail-subscriber",
            );
            expect(sent).toHaveLength(1);
        } finally {
            for (const spy of spies) spy.mockRestore();
            restore();
        }
        expect(logged.join("\n")).not.toContain("ann@example.com");
        expect(logged.join("\n")).not.toContain("/subscription/");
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

    it("counts every spelling of one inbox as that inbox", async () => {
        const t = await setup();
        const answers: number[] = [];
        for (const domain of SPELLINGS)
            answers.push((await t.subscribe(`victim@${domain}`)).status);
        await t.x.settle();
        expect(answers).toEqual([200, 200, 200, 200, 200, 429, 429]);
        expect((await t.rows()).map((r) => r.email)).toEqual(["victim@example.com"]);
        expect(t.mail.sent).toHaveLength(1);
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

    for (const [what, delay, dispatch] of [
        ["never answers", -1, { timer: false, maxBackoffMs: 1 }],
        ["outlasts the usual claim", 400, { timer: false, maxBackoffMs: 1, claimTimeoutMs: 100 }],
    ] as const)
        it(`hands a mail over once to a mail server that ${what}`, async () => {
            const sink = await slowSmtp();
            sink.answer.delay = delay;
            try {
                const t = await setup({}, { mailer: sink.mailer.layer, dispatch });
                await t.x.db.insert(statusSubscribers).values({
                    orgId: t.owner.orgId,
                    pageId: t.page.id,
                    email: "ann@example.com",
                    confirmedAt: Date.now(),
                });
                await t.post({});
                await Bun.sleep(500);
                expect(sink.got).toHaveLength(1);
            } finally {
                sink.close();
            }
        });

    it("says why a mail failed or was not answered, without the address or the mail", async () => {
        const sink = await slowSmtp();
        const logged: string[] = [];
        const spies = (["log", "warn", "error"] as const).map((level) =>
            spyOn(console, level).mockImplementation(
                (...args) => void logged.push(args.map(String).join(" ")),
            ),
        );
        try {
            const t = await setup({}, { mailer: sink.mailer.layer });
            await t.x.db.insert(statusSubscribers).values({
                orgId: t.owner.orgId,
                pageId: t.page.id,
                email: "ann@example.com",
                confirmedAt: Date.now(),
            });
            const mailed = async () =>
                ((await t.x.rows(outbox)) as (typeof outbox.$inferSelect)[])
                    .filter((r) => r.listener === "mail-subscriber")
                    .map((r) => [r.status, r.attempts, r.lastError]);
            const refused =
                "the mail server refused the message (554 5.7.1, refused as spam or against its rules)";

            sink.answer.final = "554 5.7.1 <ann@example.com> said BODY-TEXT /subscription/";
            await t.post({ body: "BODY-TEXT" });
            expect(await mailed()).toEqual([["dead", 1, refused]]);
            expect(sink.got).toHaveLength(1);
            expect(sink.got[0]).toContain("BODY-TEXT");

            sink.answer.delay = -1;
            await t.post({ body: "BODY-TEXT" });
            expect(sink.got).toHaveLength(2);
            const log = logged.join("\n");
            expect(log).toContain(refused);
            expect(log).toContain("not resent: the mail server did not answer in time");
            for (const text of [log, JSON.stringify(await mailed())])
                for (const secret of ["ann@example.com", "BODY-TEXT", "/subscription/"])
                    expect(text).not.toContain(secret);
        } finally {
            for (const spy of spies) spy.mockRestore();
            sink.close();
        }
    });

    const LOGIN = "250-sink\r\n250 AUTH PLAIN";
    for (const [what, says, final, tries, reason] of [
        ["a dead address", { RCPT: "550 5.1.1 no" }, "250 ok", 1, "the recipient (550 5.1.1"],
        ["mail refused as spam", {}, "554 5.7.1 spam", 1, "the message (554 5.7.1"],
        ["a message refused early", { DATA: "554 no" }, "250 ok", 1, "the message (554"],
        ["a full mailbox", { RCPT: "452 4.2.2 full" }, "250 ok", 20, "the recipient (452 4.2.2"],
        ["a mail put off", {}, "451 later", 20, "the message (451"],
        ["a refused sender", { MAIL: "550 no" }, "250 ok", 20, "the sender (550"],
        ["a failed login", { EHLO: LOGIN, AUTH: "535 no" }, "250 ok", 20, "the login (535"],
    ] as const)
        it(`tries ${what} ${tries === 1 ? "once" : "again and again"}`, async () => {
            const sink = await slowSmtp();
            Object.assign(sink.answer, { says, final });
            try {
                const t = await setup({}, { mailer: sink.mailer.layer });
                await t.insert("ann@example.com");
                await t.post({});
                const [mail] = await t.mails();
                expect(mail).toMatchObject({
                    status: "dead",
                    attempts: tries,
                    lastError: expect.stringContaining(`the mail server refused ${reason}`),
                });
                expect(sink.asked.filter((verb) => verb === "MAIL").length).toBeLessThanOrEqual(
                    tries,
                );
            } finally {
                sink.close();
            }
        });

    for (const [step, silent, handedOver] of [
        ["after the message", { delay: -1 }, 1],
        ["at the recipient", { silentAt: "RCPT" }, 0],
    ] as const)
        it(`stops within seconds while a mail server says nothing ${step}, and mails nobody twice`, async () => {
            const sink = await slowSmtp();
            Object.assign(sink.answer, silent);
            const restore = setEnv(sink.env);
            try {
                const t = await setup({}, { mailer: undefined, dispatch: { intervalMs: 20 } });
                await t.insert("ann@example.com");
                await crudOf(t.owner, "status-post").create({ pageId: t.page.id, title: "Slow" });
                while (!sink.asked.includes("RCPT") || sink.got.length < handedOver)
                    await Bun.sleep(10);
                const stopped = t.x.app.stop().then(() => "stopped");
                expect(await Promise.race([stopped, Bun.sleep(15_000)])).toBe("stopped");
                expect(sink.got).toHaveLength(handedOver);

                Object.assign(sink.answer, { delay: 0, silentAt: "" });
                const next = await openApp({ mailer: undefined, databaseUrl: TEST_DATABASE_URL! });
                await next.db.update(outbox).set({ availableAt: new Date(0) });
                await next.settle();
                expect(sink.got).toHaveLength(1);
            } finally {
                restore();
                sink.close();
            }
        });

    it("keeps trying, and says why, while the stored mail password cannot be read", async () => {
        const t = await setup();
        await t.insert("ann@example.com");
        await crudOf(t.owner, "status-post").create({ pageId: t.page.id, title: "Slow API" });
        await t.x.db.insert(instanceSettings).values({
            id: "instance",
            smtpHost: "mail.test",
            smtpUser: "u",
            smtpPasswordEnc: encryptSecret("the secret before".repeat(3), "hunter2"),
            mailFrom: "status@acme.test",
            updatedAt: Date.now(),
            updatedBy: "",
        });
        const restarted = await openApp({
            edition: "self-hosted",
            mailer: undefined,
            databaseUrl: TEST_DATABASE_URL!,
        });
        await restarted.settle();
        const [mail] = await t.mails();
        expect(mail).toMatchObject({
            status: "dead",
            attempts: 20,
            lastError: expect.stringContaining("The stored SMTP password cannot be read"),
        });
    });

    it("keeps trying while the mail server is down for longer than a moment", async () => {
        const t = await setup();
        await t.confirmed("ann@example.com");
        t.mail.outage.sends = 15;
        await t.post({});
        expect(t.mail.sent).toHaveLength(1);
    });

    for (const [change, mails] of [
        ["nothing", 1],
        ["the page to posts only", 0],
        ["the monitor off the page", 0],
        ["the monitor deleted", 0],
    ] as const)
        it(`checks again before a waiting outage mail, after changing ${change}`, async () => {
            const t = await setup({}, { dispatch: { timer: false, maxBackoffMs: 60_000 } });
            await t.confirmed("ann@example.com");
            t.mail.bad.add("ann@example.com");
            t.x.world.down.add("https://site.test/");
            await t.x.checkDue(Date.now() + 3_600_000);
            for (let i = 0; i < 3; i++) await t.x.app.events!.drain();
            const pages = crudOf(t.owner, "status-page");
            if (change === "the page to posts only")
                await expectStatus(await pages.update(t.page.id, { emailUpdates: "posts" }), 200);
            if (change === "the monitor off the page")
                await expectStatus(await pages.update(t.page.id, { groups: [] }), 200);
            if (change === "the monitor deleted")
                await expectStatus(await crudOf(t.owner, "monitor").remove(t.monitor.id), 200);
            t.mail.bad.clear();
            await t.x.db
                .update(outbox)
                .set({ availableAt: new Date(0) })
                .where(eq(outbox.listener, "mail-subscriber"));
            await t.x.settle();
            expect(t.mail.sent).toHaveLength(mails);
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
        // How long a thousand mails take is the machine's business: wait for them, inside the test's limit.
        const until = async (done: () => boolean) => {
            for (const end = Date.now() + 240_000; !done() && Date.now() < end;)
                await Bun.sleep(10);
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
    }, 300_000);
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
