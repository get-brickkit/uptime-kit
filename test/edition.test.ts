import { describe, expect, it, spyOn } from "bun:test";
import { createServer, type AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { invitation, member, organization, user } from "../src/auth-schema";
import { bootstrapAdmin } from "../src/bootstrap";
import { createMailer, decryptSecret, encryptSecret, parseSmtpUrl } from "../src/mail";
import { Mailer } from "../src/notify";
import { instanceSettings } from "../src/schema";
import { fakeNet, expectStatus, open, type Account } from "./helpers";
import { describeDatabase } from "./db";

const ADMIN = {
    ADMIN_EMAIL: "Admin@Example.com",
    ADMIN_PASSWORD: "correct horse battery",
    ADMIN_ORG_NAME: "Acme",
};

async function server(options: Parameters<typeof open>[0] = {}) {
    const x = await open({ edition: "self-hosted", ...options });
    const db = x.db as any;
    await bootstrapAdmin(x.auth, db, ADMIN);
    const admin = await x.signIn("admin@example.com", ADMIN.ADMIN_PASSWORD);
    const invite = async (email: string, role = "member") => {
        const sent = await admin.raw("/api/auth/organization/invite-member", {
            email,
            role,
            organizationId: admin.orgId,
        });
        await expectStatus(sent, 200);
        return ((await sent.json()) as { id: string }).id;
    };
    return { x, db, admin, invite };
}

const smtp = {
    host: "smtp.example.com",
    port: 465,
    secure: true,
    user: "mailer",
    from: "Uptime <alerts@example.com>",
};

describeDatabase("editions", () => {
    it("says what it is, and cloud sign-up stays open", async () => {
        const x = await open({ edition: "cloud" });
        const response = await x.send("/api/uptime/instance", "GET");
        expect(await response.json()).toMatchObject({
            edition: "cloud",
            signUpOpen: true,
            domainSlug: null,
        });
        await x.signUp("open@example.com");
        const s = await server();
        expect(await (await s.x.send("/api/uptime/instance", "GET")).json()).toMatchObject({
            edition: "self-hosted",
            signUpOpen: false,
        });
    });

    it("bootstraps the first user once, as owner of the named organization", async () => {
        const x = await open({ edition: "self-hosted" });
        const db = x.db as any;
        expect(await bootstrapAdmin(x.auth, db, { ADMIN_EMAIL: "a@b.co" })).toBe("missing");
        expect(await bootstrapAdmin(x.auth, db, { ...ADMIN, ADMIN_PASSWORD: "short" })).toBe(
            "missing",
        );
        expect(await db.select().from(user)).toHaveLength(0);
        expect(await bootstrapAdmin(x.auth, db, ADMIN)).toBe("created");
        expect(
            await bootstrapAdmin(x.auth, db, { ...ADMIN, ADMIN_EMAIL: "other@example.com" }),
        ).toBe("exists");
        expect(await db.select().from(user)).toHaveLength(1);
        const [org] = await db.select().from(organization);
        expect(org.name).toBe("Acme");
        const [owner] = await db.select().from(member);
        expect(owner.role).toBe("owner");
        const refused = await x.send("/api/auth/sign-up/email", "POST", {
            email: "late@example.com",
            password: "correct horse battery",
            name: "late",
        });
        expect(refused.status).toBe(403);
    });

    it("refuses sign-up without a pending invitation, and accepts it with one", async () => {
        const { x, db, admin, invite } = await server();
        const refused = await x.send("/api/auth/sign-up/email", "POST", {
            email: "bob@example.com",
            password: "correct horse battery",
            name: "bob",
        });
        expect(refused.status).toBe(403);
        expect(await refused.text()).toContain("Sign-up is by invitation on this server");

        const id = await invite("Bob@Example.com");
        const bob = await x.signUp("bob@example.com");
        expect(await db.select().from(member).where(eq(member.userId, bob.id))).toHaveLength(0);
        expect(await db.select().from(organization)).toHaveLength(1);
        await expectStatus(
            await bob.raw("/api/auth/organization/accept-invitation", { invitationId: id }),
            200,
        );
        const [joined] = await db.select().from(member).where(eq(member.userId, bob.id));
        expect(joined).toMatchObject({ organizationId: admin.orgId, role: "member" });

        await invite("old@example.com");
        await db
            .update(invitation)
            .set({ expiresAt: new Date(Date.now() - 1000) })
            .where(eq(invitation.email, "old@example.com"));
        const old = await x.send("/api/auth/sign-up/email", "POST", {
            email: "old@example.com",
            password: "correct horse battery",
            name: "old",
        });
        expect(old.status).toBe(403);

        await db.update(member).set({ role: "admin" }).where(eq(member.userId, bob.id));
        await bob.call("/api/auth/organization/invite-member", {
            email: "friend@example.com",
            role: "member",
            organizationId: admin.orgId,
        });
        await db.delete(member).where(eq(member.userId, bob.id));
        const friend = await x.send("/api/auth/sign-up/email", "POST", {
            email: "friend@example.com",
            password: "correct horse battery",
            name: "friend",
        });
        expect(friend.status).toBe(403);
    });
});

describeDatabase("mail server settings", () => {
    it("stores the password sealed and never returns it", async () => {
        const { x, db, admin } = await server();
        const empty = await admin.call("/api/uptime/smtp-settings");
        expect(empty).toMatchObject({ host: "", hasPassword: false });

        const saved = await admin.call(
            "/api/uptime/save-smtp-settings",
            { ...smtp, password: "hunter2-secret" },
            "PUT",
        );
        expect(saved).toMatchObject({ host: smtp.host, hasPassword: true });
        const read = await admin.raw("/api/uptime/smtp-settings");
        expect(await read.text()).not.toContain("hunter2");
        expect(JSON.stringify(saved)).not.toContain("hunter2");

        const [row] = await db.select().from(instanceSettings);
        expect(row.smtpPasswordEnc).not.toContain("hunter2");
        expect(decryptSecret("x".repeat(40), row.smtpPasswordEnc)).toBe("hunter2-secret");

        await admin.call("/api/uptime/save-smtp-settings", { ...smtp, user: "other" }, "PUT");
        expect((await admin.call("/api/uptime/smtp-settings")).hasPassword).toBe(true);
        await admin.call("/api/uptime/save-smtp-settings", { ...smtp, password: "" }, "PUT");
        expect((await admin.call("/api/uptime/smtp-settings")).hasPassword).toBe(false);

        const bad = await admin.raw(
            "/api/uptime/save-smtp-settings",
            { ...smtp, from: "nope" },
            "PUT",
        );
        expect(bad.status).toBe(400);
        void x;
    });

    it("is for owners and admins only, and not there in cloud", async () => {
        const { x, admin, invite } = await server();
        const id = await invite("mia@example.com");
        const mia = await x.signUp("mia@example.com");
        await mia.raw("/api/auth/organization/accept-invitation", { invitationId: id });
        for (const [path, body, method] of [
            ["/api/uptime/smtp-settings", undefined, "GET"],
            ["/api/uptime/save-smtp-settings", smtp, "PUT"],
            ["/api/uptime/smtp-test", {}, "POST"],
        ] as const)
            await expectStatus(await mia.raw(path, body, method), 403);
        await expectStatus(await admin.raw("/api/uptime/smtp-settings"), 200);

        const cloud = await open({ edition: "cloud" });
        const owner: Account = await cloud.signUp();
        for (const [path, body, method] of [
            ["/api/uptime/smtp-settings", undefined, "GET"],
            ["/api/uptime/save-smtp-settings", smtp, "PUT"],
            ["/api/uptime/smtp-test", {}, "POST"],
        ] as const)
            await expectStatus(await owner.raw(path, body, method), 404);
    });

    it("tests the mail server by mailing the caller", async () => {
        const mails: { to: string }[] = [];
        const mailer = Layer.succeed(Mailer, {
            send: (m) => Effect.sync(() => void mails.push(m)),
        });
        const { admin } = await server({ mailer });
        expect(await admin.call("/api/uptime/smtp-test", {})).toEqual({ ok: true, error: null });
        expect(mails.map((m) => m.to)).toEqual(["admin@example.com"]);

        const bare = await server();
        expect(await bare.admin.call("/api/uptime/smtp-test", {})).toEqual({
            ok: false,
            error: "No mail server is configured",
        });
    });
});

describe("mail settings that cannot be read", () => {
    it("fail a mail in our own words, and leave the query to the log", async () => {
        const cause = new Error('Failed query: select "smtp_host" from "instance_settings"');
        const log = spyOn(console, "error").mockImplementation(() => {});
        const from = { where: () => Promise.reject(cause) };
        const mailer = createMailer({
            db: { select: () => ({ from: () => from }) },
            secret: "s".repeat(40),
            net: fakeNet({}, () => true),
            selfHosted: true,
            env: {},
        });
        try {
            const failed = await Effect.runPromise(
                Effect.gen(function* () {
                    yield* (yield* Mailer).send({ to: "ops@y.co", subject: "s", text: "t" });
                }).pipe(Effect.provide(mailer.layer), Effect.flip),
            );
            expect(failed.message).toBe("the mail settings could not be read");
            expect(log.mock.calls.flat()).toContain(cause);
        } finally {
            log.mockRestore();
        }
    });
});

describe("mailer", () => {
    it("seals and opens with the same secret only", () => {
        const sealed = encryptSecret("a".repeat(40), "hunter2-plain");
        expect(sealed).not.toContain("hunter2-plain");
        expect(decryptSecret("a".repeat(40), sealed)).toBe("hunter2-plain");
        expect(() => decryptSecret("b".repeat(40), sealed)).toThrow();
        expect(encryptSecret("a".repeat(40), "hunter2-plain")).not.toBe(sealed);
    });

    it("reads SMTP_URL", () => {
        expect(parseSmtpUrl("smtps://us%40er:p%3Aw@mail.example.com:465", "a@b.co")).toEqual({
            host: "mail.example.com",
            port: 465,
            secure: true,
            user: "us@er",
            password: "p:w",
            from: "a@b.co",
        });
        expect(parseSmtpUrl("http://x", "a@b.co")).toBeNull();
    });

    it("sends to the address that passed the network check, and refuses private ones", async () => {
        const used: any[] = [];
        const sent: any[] = [];
        const createTransport = ((options: any) => {
            used.push(options);
            return { sendMail: async (m: any) => void sent.push(m), close() {} };
        }) as any;
        const env = { SMTP_URL: "smtps://u:p@mail.example.com", MAIL_FROM: "a@b.co" };
        const mail = { to: "x@y.co", subject: "s", text: "t" };
        const send = (net: any) =>
            Effect.runPromise(
                Effect.gen(function* () {
                    yield* (yield* Mailer).send(mail);
                }).pipe(
                    Effect.provide(
                        createMailer({
                            db: null,
                            secret: "s".repeat(40),
                            net,
                            selfHosted: false,
                            env,
                            createTransport,
                        }).layer,
                    ),
                    Effect.match({ onFailure: (e) => e.reason, onSuccess: () => "sent" }),
                ),
            );
        expect(await send(fakeNet({ "mail.example.com": ["93.184.216.34"] }, () => true))).toBe(
            "sent",
        );
        expect(used[0]).toMatchObject({
            host: "93.184.216.34",
            port: 465,
            secure: true,
            auth: { user: "u", pass: "p" },
            tls: { servername: "mail.example.com" },
        });
        expect(sent[0]).toMatchObject({ from: "a@b.co", to: "x@y.co" });
        expect(await send(fakeNet({ "mail.example.com": ["10.0.0.5"] }, () => false))).toContain(
            "private",
        );
    });

    // A real nodemailer against a server that answers as `answer` says, and "ok" where it says nothing.
    const reasonWhen = async (
        answer: (line: string, seen: string[]) => string | undefined,
        { login = "PLAIN" } = {},
    ) => {
        const server = createServer((socket) => {
            const seen: string[] = [];
            let inMessage = false;
            let unfinished = "";
            socket.on("error", () => {});
            socket.write("220 mail.test\r\n");
            socket.on("data", (data) => {
                // A line may be split over chunks, so only the finished ones are read.
                const lines = (unfinished + data).split("\r\n");
                unfinished = lines.pop()!;
                for (const line of lines.filter(Boolean)) {
                    seen.push(line);
                    if (inMessage && line !== ".") continue;
                    const verb = line.split(" ")[0]!.toUpperCase();
                    const usual =
                        verb === "EHLO"
                            ? `250-mail.test\r\n250 AUTH ${login}`
                            : line === "AUTH LOGIN" || seen.at(-2) === "AUTH LOGIN"
                              ? "334 go on"
                              : verb === "AUTH" || seen.at(-3) === "AUTH LOGIN"
                                ? "235 ok"
                                : verb === "DATA"
                                  ? "354 go on"
                                  : "250 ok";
                    const said = answer(line, seen) ?? usual;
                    inMessage = verb === "DATA" && said.startsWith("354");
                    socket.write(`${said}\r\n`);
                }
            });
        });
        await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
        const { port } = server.address() as AddressInfo;
        const mailer = createMailer({
            db: null,
            secret: "s".repeat(40),
            net: fakeNet({ "mail.test": ["127.0.0.1"] }, () => true),
            selfHosted: false,
            env: {
                SMTP_URL: `smtp://user:hunter2@mail.test:${port}`,
                MAIL_FROM: "a@b.co",
            },
        });
        try {
            return await Effect.runPromise(
                Effect.gen(function* () {
                    yield* (yield* Mailer).send({ to: "ops@y.co", subject: "s", text: "t" });
                }).pipe(
                    Effect.provide(mailer.layer),
                    Effect.match({ onFailure: (e) => e.message, onSuccess: () => "sent" }),
                ),
            );
        } finally {
            server.close();
        }
    };
    const auth = (seen: string[]) => seen.find((line) => line.startsWith("AUTH PLAIN"))!;
    const at = (step: string, said: (line: string, seen: string[]) => string) =>
        ((line, seen) => (line.startsWith(step) ? said(line, seen) : undefined)) as Parameters<
            typeof reasonWhen
        >[0];

    it("names the step, the codes and what they mean, and none of the server's words", async () => {
        const link = "https://up.test/reset?token=RESET-TOKEN";
        const cases: [string, string, string][] = [
            ["AUTH", "535 5.7.8 no: AUTH", "login (535 5.7.8, wrong user or password)"],
            ["AUTH", "535 5.7.1 no", "login (535 5.7.1, wrong user or password)"],
            ["AUTH", "534-5.7.9 no\r\n534 no", "login (534 5.7.9, it wants an app password)"],
            ["RCPT", "550 5.1.1 <ops@y.co>", "recipient (550 5.1.1, no such mailbox)"],
            ["RCPT", "550 no", "recipient (550, no such mailbox, or relay denied)"],
            ["RCPT", "554 5.7.1 no", "recipient (554 5.7.1, relay or access denied)"],
            ["RCPT", "450 4.1.2 no", "recipient (450 4.1.2, domain not found)"],
            ["RCPT", "452 4.2.2 no", "recipient (452 4.2.2, the mailbox is full)"],
            ["RCPT", "552 5.2.2 no", "recipient (552 5.2.2, the mailbox is full)"],
            ["RCPT", "452 4.3.1 no", "recipient (452 4.3.1, the mail server's disk is full)"],
            ["RCPT", "450 4.7.1 no", "recipient (450 4.7.1, try again later)"],
            ["RCPT", "451 4.7.1 no", "recipient (451 4.7.1, try again later)"],
            [
                "RCPT",
                "454 4.7.1 <x>: Relay access denied",
                "recipient (454 4.7.1, relay or access denied)",
            ],
            [
                "RCPT",
                "550 5.7.606 no",
                "recipient (550 5.7.606, refused by the server's policy, or relay denied)",
            ],
            [
                "RCPT",
                "550 5.7.25 no",
                "recipient (550 5.7.25, refused by the server's policy, or relay denied)",
            ],
            ["RCPT", "550 5.7.1 no", "recipient (550 5.7.1, relay or access denied)"],
            [
                "MAIL",
                "530 5.7.0 no",
                "sender (530 5.7.0, it wants a login or a secure connection first)",
            ],
            [".", "550 5.7.606 no", "message (550 5.7.606, refused as spam or against its rules)"],
            ["RCPT", "550 5.1.1x no", "recipient (550, no such mailbox, or relay denied)"],
            ["RCPT", "550 no 5.1.1", "recipient (550, no such mailbox, or relay denied)"],
            ["RCPT", "599 5.9.9 no", "recipient (599 5.9.9)"],
            ["RCPT", "55512345 no", "recipient"],
            ["RCPT", "550 no\0\x1b[31m", "recipient (550, no such mailbox, or relay denied)"],
            ["RCPT", `550 5.1.1 ${"x".repeat(900_000)}`, "recipient (550 5.1.1, no such mailbox)"],
            ["MAIL", "550 no", "sender (550, the address is not allowed)"],
            ["MAIL", "421 no", "sender (421, busy or too many mails, try again later)"],
            ["DATA", `554 ${link}`, "message (554, refused as spam or against its rules)"],
            [
                ".",
                `550 5.7.1 spam: ${link}`,
                "message (550 5.7.1, refused as spam or against its rules)",
            ],
        ];
        const said = await Promise.all(
            cases.map(([step, reply]) => reasonWhen(at(step, () => reply))),
        );
        expect(said).toEqual(cases.map(([, , is]) => `the mail server refused the ${is}`));
    });

    it("gives the same reason whether or not a reply repeats the password", async () => {
        const refused = "the mail server refused the recipient (550 5.1.1, no such mailbox)";
        // What a server can repeat of a login it saw.
        const replies = await Promise.all([
            reasonWhen(at("RCPT", (_, seen) => `550 5.1.1 session was <${auth(seen)}>`)),
            reasonWhen(
                at("RCPT", (_, seen) => `550 5.1.1 ${seen[seen.indexOf("AUTH LOGIN") + 2]}`),
                { login: "LOGIN" },
            ),
            reasonWhen(at("AUTH", (line) => `235 ok\r\n550 5.1.1 <${line}>`)),
        ]);
        expect(replies).toEqual([
            refused,
            refused,
            "the mail server refused the sender (550 5.1.1, no such mailbox)",
        ]);

        const pick = <T>(from: readonly T[]) => from[Math.floor(Math.random() * from.length)]!;
        const word = (length: number) =>
            Array.from({ length }, () => pick([..."abcXYZ0189.-!@ é"])).join("");
        let reply = "";
        let command = "";
        const password = `${word(12)}hunter2`;
        const mailer = createMailer({
            db: null,
            secret: "s".repeat(40),
            net: fakeNet({ "mail.test": ["93.184.216.34"] }, () => true),
            selfHosted: false,
            env: {
                SMTP_URL: `smtp://user:${encodeURIComponent(password)}@mail.test`,
                MAIL_FROM: "a@b.co",
            },
            createTransport: (() => ({
                sendMail: async () => {
                    throw Object.assign(new Error(reply), { response: reply, command });
                },
                close() {},
            })) as never,
        });
        const reason = (text: string, to: string) => {
            reply = text;
            return Effect.runPromise(
                Effect.gen(function* () {
                    yield* (yield* Mailer).send({ to, subject: "s", text: "t" });
                }).pipe(Effect.provide(mailer.layer), Effect.flip),
            ).then((e) => e.message);
        };
        const sent = [
            password,
            Buffer.from(password).toString("base64"),
            Buffer.from(`\0user\0${password}`).toString("base64"),
        ];
        for (let n = 0; n < 1000; n++) {
            command = pick(["AUTH PLAIN", "MAIL FROM", "RCPT TO", "DATA", "CONN"]);
            const codes = `${pick([421, 450, 535, 550, 554])}${pick(["", " 5.1.1", " 5.7.1", " 4.2.2"])}`;
            const secret = pick(sent);
            const from = Math.floor(Math.random() * (secret.length - 1));
            const part = secret.slice(from, from + 1 + Math.floor(Math.random() * secret.length));
            const other = word(part.length);
            const [hit, miss] = [
                await reason(`${codes} <${part}@y.co> no`, `${part}@y.co`),
                await reason(`${codes} <${other}@y.co> no`, `${other}@y.co`),
            ];
            expect(hit).toBe(miss);
            expect(hit).toContain(`(${codes}`);
        }
    });

    it("says what went wrong when the mail server gave no reply", async () => {
        const fails = (error: object) =>
            Effect.runPromise(
                Effect.gen(function* () {
                    yield* (yield* Mailer).send({ to: "ops@y.co", subject: "s", text: "t" });
                }).pipe(
                    Effect.provide(
                        createMailer({
                            db: null,
                            secret: "s".repeat(40),
                            net: fakeNet({ "mail.test": ["93.184.216.34"] }, () => true),
                            selfHosted: false,
                            env: { SMTP_URL: "smtp://u:p@mail.test", MAIL_FROM: "a@b.co" },
                            createTransport: (() => ({
                                sendMail: async () => {
                                    throw Object.assign(new Error("ops@y.co"), error);
                                },
                                close() {},
                            })) as never,
                        }).layer,
                    ),
                    Effect.flip,
                ),
            ).then((e) => e.message);
        // The codes nodemailer gives, as seen against real servers.
        expect(await fails({ code: "ESOCKET", originalCode: "ECONNREFUSED" })).toBe(
            "the mail server could not be reached (ECONNREFUSED)",
        );
        expect(await fails({ code: "ESOCKET", originalCode: "DEPTH_ZERO_SELF_SIGNED_CERT" })).toBe(
            "the secure connection to the mail server failed (DEPTH_ZERO_SELF_SIGNED_CERT)",
        );
        expect(await fails({ code: "ETIMEDOUT" })).toBe("the mail server did not answer in time");
        expect(await fails({ code: "ECONNECTION" })).toBe("the mail server closed the connection");
        expect(await fails({ code: "EAUTH" })).toBe(
            "the mail settings have a user but no password",
        );
        expect(await fails({ code: "EENVELOPE" })).toBe(
            "the sender or the recipient address is not valid",
        );
    });

    it("says why when no address of the mail server works", async () => {
        const reason = (addresses: string[], allowed = () => true) =>
            Effect.runPromise(
                Effect.gen(function* () {
                    yield* (yield* Mailer).send({ to: "ops@y.co", subject: "s", text: "t" });
                }).pipe(
                    Effect.provide(
                        createMailer({
                            db: null,
                            secret: "s".repeat(40),
                            net: fakeNet({ "mail.test": addresses }, allowed),
                            selfHosted: false,
                            env: { SMTP_URL: "smtp://mail.test:1", MAIL_FROM: "a@b.co" },
                        }).layer,
                    ),
                    Effect.flip,
                ),
            ).then((e) => e.message);
        expect(await reason(["127.0.0.1", "::1"])).toBe(
            "the mail server could not be reached (ECONNREFUSED)",
        );
        expect(await reason(["10.0.0.5", "10.0.0.6"], () => false)).toBe(
            "the mail server's address is private or reserved",
        );
        // Every address silent until the limit, without the wait.
        const timeout = spyOn(AbortSignal, "timeout").mockImplementation(() =>
            AbortSignal.abort(new DOMException("The operation timed out.", "TimeoutError")),
        );
        try {
            expect(await reason(["127.0.0.1", "::1"])).toBe(
                "the mail server did not answer in time",
            );
        } finally {
            timeout.mockRestore();
        }
    });
});
