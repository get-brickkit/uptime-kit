import { describe, expect, it } from "bun:test";
import { createServer, type AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { invitation, member, organization, user } from "../src/auth-schema";
import { bootstrapAdmin } from "../src/bootstrap";
import { createMailer, decryptSecret, encryptSecret, parseSmtpUrl } from "../src/mail";
import { Mailer } from "../src/notify";
import { instanceSettings } from "../src/schema";
import { fakeNet, expectStatus, open, type Account } from "./helpers";
import { hasDatabase } from "./db";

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

describe.skipIf(!hasDatabase)("editions", () => {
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
    });
});

describe.skipIf(!hasDatabase)("mail server settings", () => {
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

        await admin.call("/api/uptime/save-smtp-settings", { ...smtp, port: 587 }, "PUT");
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

    // A real nodemailer against a server that repeats what it was sent.
    it("says why a mail server turned a mail down, without the password or the address", async () => {
        const reasonWhen = async (refused: "AUTH" | "RCPT") => {
            const server = createServer((socket) => {
                socket.write("220 mail.test\r\n");
                socket.on("data", (data) => {
                    for (const line of data.toString().split("\r\n").filter(Boolean)) {
                        const verb = line.split(" ")[0]!.toUpperCase();
                        if (verb === "EHLO") socket.write("250-mail.test\r\n250 AUTH PLAIN\r\n");
                        else if (verb === refused)
                            socket.write(`${verb === "AUTH" ? 535 : 550} no: ${line}\r\n`);
                        else socket.write(verb === "AUTH" ? "235 ok\r\n" : "250 ok\r\n");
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
                env: { SMTP_URL: `smtp://user:hunter2@mail.test:${port}`, MAIL_FROM: "a@b.co" },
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
        // The AUTH line holds the password in base64, and the server repeats it.
        expect(await reasonWhen("AUTH")).toBe("the mail server refused the login (535)");
        const refused = await reasonWhen("RCPT");
        expect(refused).toContain("550 no: RCPT TO:<o***@y.co>");
        expect(refused).not.toContain("ops@y.co");
    });
});
