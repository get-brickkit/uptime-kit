import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import nodemailer from "nodemailer";
import { Mailer, NotifyFailed, type Mail } from "./notify";
import { instanceSettings } from "./schema";
import { resolveAllowed, type Net } from "./ssrf";

export const SETTINGS_ID = "instance";

const key = (secret: string) =>
    Buffer.from(hkdfSync("sha256", secret, "uptime-kit/instance-settings", "smtp-password", 32));

/** AES-256-GCM with a key derived from the auth secret. Format: v1.iv.tag.ciphertext, base64. */
export function encryptSecret(secret: string, plain: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key(secret), iv);
    const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return ["v1", iv, cipher.getAuthTag(), body]
        .map((p) => (typeof p === "string" ? p : p.toString("base64")))
        .join(".");
}

/** @throws When the value was not made with this secret. */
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

/** `smtps://user:pass@host:465` (implicit TLS) or `smtp://...:587` (STARTTLS when offered). Null when it is not one. */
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
    /** The auth secret: the settings password is sealed with a key derived from it. */
    secret: string;
    net: Net;
    /** The database row is read only on a self-hosted install. */
    selfHosted: boolean;
    env?: Record<string, string | undefined>;
    /** Tests replace nodemailer. */
    createTransport?: typeof nodemailer.createTransport;
}

const TTL_MS = 30_000;

/**
 * The mailer, resolved on every send so a change of settings needs no restart:
 * the settings row (self-hosted), else `SMTP_URL` + `MAIL_FROM`, else the console.
 * The answer is cached for a short while and dropped by `invalidate`.
 */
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

    const deliver = async (smtp: Smtp, mail: Mail) => {
        // Connect to the address that was checked, as probes do, so a name cannot answer differently between check and use.
        const [address] = await resolveAllowed(net, smtp.host);
        const transport = createTransport({
            host: address,
            port: smtp.port,
            secure: smtp.secure,
            auth: smtp.user ? { user: smtp.user, pass: smtp.password } : undefined,
            tls: { servername: smtp.host },
            connectionTimeout: 10_000,
            greetingTimeout: 10_000,
            socketTimeout: 20_000,
        });
        try {
            await transport.sendMail({ from: smtp.from, ...mail });
        } finally {
            transport.close();
        }
    };

    const send = (mail: Mail) =>
        Effect.tryPromise({
            try: async () => {
                const { config, error } = await load();
                if (error) throw new Error(error);
                // No server configured: development logs the mail, as MailerConsole does.
                if (!config)
                    return console.log(`[mail] to ${mail.to}: ${mail.subject}\n${mail.text}`);
                await deliver(config, mail);
            },
            catch: (cause) =>
                new NotifyFailed({
                    reason: cause instanceof Error ? cause.message : "the mail could not be sent",
                }),
        });
    return {
        layer: Layer.succeed(Mailer, { send }),
        /** Whether a real mail server is configured right now. */
        configured: async () => (await load()).config !== null,
        invalidate: () => void (cached = undefined),
    };
}
