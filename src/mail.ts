import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import nodemailer from "nodemailer";
import { Mailer, NotifyFailed, type Mail } from "./notify";
import { instanceSettings } from "./schema";
import { openSocket, resolveAllowed, type Net } from "./ssrf";

export const SETTINGS_ID = "instance";

// The app's first name, kept: it is part of the key that opens passwords already saved.
const key = (secret: string) =>
    Buffer.from(hkdfSync("sha256", secret, "uptime-kit/instance-settings", "smtp-password", 32));

export function encryptSecret(secret: string, plain: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key(secret), iv);
    const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return ["v1", iv, cipher.getAuthTag(), body]
        .map((p) => (typeof p === "string" ? p : p.toString("base64")))
        .join(".");
}

export function decryptSecret(secret: string, sealed: string): string {
    const [version, iv, tag, body] = sealed.split(".");
    if (version !== "v1" || !iv || !tag || !body) throw new Error("unknown format");
    const decipher = createDecipheriv("aes-256-gcm", key(secret), Buffer.from(iv, "base64"));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(body, "base64")), decipher.final()]).toString(
        "utf8",
    );
}

export interface Smtp {
    host: string;
    port: number;
    secure: boolean;
    user: string;
    password: string;
    from: string;
}

export function parseSmtpUrl(url: string, from: string): Smtp | null {
    try {
        const u = new URL(url);
        if (u.protocol !== "smtp:" && u.protocol !== "smtps:") return null;
        const secure = u.protocol === "smtps:";
        return {
            host: u.hostname.replace(/^\[|\]$/g, ""),
            port: Number(u.port) || (secure ? 465 : 587),
            secure,
            user: decodeURIComponent(u.username),
            password: decodeURIComponent(u.password),
            from,
        };
    } catch {
        return null;
    }
}

export interface MailerOptions {
    db: any;
    secret: string;
    net: Net;
    selfHosted: boolean;
    env?: Record<string, string | undefined>;
    createTransport?: typeof nodemailer.createTransport;
}

const TTL_MS = 30_000;
const CONNECT_MS = 10_000;

export function createMailer({
    db,
    secret,
    net,
    selfHosted,
    env = process.env,
    createTransport = nodemailer.createTransport,
}: MailerOptions) {
    let cached: { until: number; config: Smtp | null; error?: string } | undefined;

    const load = async () => {
        if (cached && cached.until > Date.now()) return cached;
        let config: Smtp | null = null;
        let error: string | undefined;
        const [row] = selfHosted
            ? await db.select().from(instanceSettings).where(eq(instanceSettings.id, SETTINGS_ID))
            : [];
        if (row?.smtpHost) {
            try {
                config = {
                    host: row.smtpHost,
                    port: row.smtpPort,
                    secure: row.smtpSecure,
                    user: row.smtpUser,
                    password: row.smtpPasswordEnc ? decryptSecret(secret, row.smtpPasswordEnc) : "",
                    from: row.mailFrom,
                };
            } catch {
                error =
                    "The stored SMTP password cannot be read (the auth secret changed?). Enter it again in the mail settings.";
            }
        } else if (env.SMTP_URL) {
            config = parseSmtpUrl(env.SMTP_URL, env.MAIL_FROM ?? "");
            if (!config) error = "SMTP_URL is not a valid smtp:// or smtps:// URL";
            else if (!config.from) error = "MAIL_FROM is not set";
        }
        cached = { until: Date.now() + TTL_MS, config, error };
        return cached;
    };

    const deliver = async (smtp: Smtp, { once, ...mail }: Mail) => {
        let left = false;
        const quiet = () => {};
        const [address] = await resolveAllowed(net, smtp.host);
        const transport = createTransport({
            host: address,
            port: smtp.port,
            secure: smtp.secure,
            auth: smtp.user ? { user: smtp.user, pass: smtp.password } : undefined,
            tls: { servername: smtp.host },
            // Nodemailer gets the socket of whichever address answers; `host` stays a checked address.
            getSocket: (_options: unknown, done: (error: Error | null, socket?: any) => void) =>
                void openSocket(
                    net,
                    smtp.host,
                    smtp.port,
                    CONNECT_MS,
                    AbortSignal.timeout(CONNECT_MS),
                ).then(
                    ({ socket }) => done(null, { connection: socket }),
                    (error) => done(error),
                ),
            connectionTimeout: CONNECT_MS,
            greetingTimeout: 10_000,
            // RFC 5321 gives a server ten minutes to answer a message; a slow one must not be resent to.
            socketTimeout: once ? 120_000 : 20_000,
            // This log entry is nodemailer's only word that the whole message has been handed over.
            logger: {
                info: (entry: { tnx?: string }) => void (left ||= entry?.tnx === "message"),
                trace: quiet,
                debug: quiet,
                warn: quiet,
                error: quiet,
                fatal: quiet,
            } as any,
        });
        try {
            await transport.sendMail({ from: smtp.from, ...mail });
        } catch (cause) {
            // No response code after the message left: the server may well have it. A refusal has one.
            const maybeSent = once && left && !(cause as { responseCode?: number }).responseCode;
            throw Object.assign(cause as Error, { maybeSent });
        } finally {
            transport.close();
        }
    };

    const send = (mail: Mail) =>
        Effect.tryPromise({
            try: async () => {
                const { config, error } = await load();
                if (error) throw new Error(error);
                if (!config)
                    return console.log(`[mail] to ${mail.to}: ${mail.subject}\n${mail.text}`);
                await deliver(config, mail);
            },
            catch: (cause) =>
                new NotifyFailed({
                    reason: cause instanceof Error ? cause.message : "the mail could not be sent",
                    maybeSent: (cause as { maybeSent?: boolean }).maybeSent,
                }),
        });
    return {
        layer: Layer.succeed(Mailer, { send }),
        configured: async () => (await load()).config !== null,
        invalidate: () => void (cached = undefined),
    };
}
