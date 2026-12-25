import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import nodemailer from "nodemailer";
import { maskEmail } from "./channels";
import { Mailer, NotifyFailed, type Mail } from "./notify";
import { instanceSettings } from "./schema";
import { resolveAllowed, type Net } from "./ssrf";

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

const REFUSED: Record<string, string> = {
    "MAIL FROM": "the sender",
    "RCPT TO": "the recipient",
    DATA: "the message",
};
// It starts only where a word does: a match tried at every letter takes minutes on a very long reply.
const ADDRESS = /(?<![^\s<>()"',;:])[^\s<>()"',;:]+@[^\s<>()"',;:]+/g;
const MAX_REASON = 300;

const base64 = (text: string) => Buffer.from(text).toString("base64");

/** Whether a mail server's reply holds the password, or four characters of it in a row, as typed or as a login sends it. */
function repeatsPassword(reply: string, { user, password }: Smtp): boolean {
    if (!password) return false;
    const bare = (text: string) => text.replace(/[\s\p{C}]/gu, "").toLowerCase();
    const said = bare(reply.replace(/^\d{3}[- ]/gm, ""));
    return [
        password,
        // How nodemailer reads a reply that is not all UTF-8.
        Buffer.from(password).toString("latin1"),
        base64(password),
        base64(`\0${user}\0${password}`),
    ].some((sent) => {
        const text = bare(sent);
        for (let i = 0; i === 0 || i + 4 <= text.length; i++)
            if (said.includes(text.slice(i, i + 4))) return true;
        return false;
    });
}

/** Why a mail was not sent, fit for the log and the database: no password, nothing of the mail, addresses masked. */
function failureReason(cause: unknown, smtp: Smtp): string {
    const {
        message,
        response,
        responseCode,
        command = "",
    } = cause as Error & { response?: string; responseCode?: number; command?: string };
    // Only these come after the login and before the mail, whose text can hold a reset link.
    const quotable = command === "MAIL FROM" || command === "RCPT TO";
    if (response && (!quotable || repeatsPassword(response, smtp))) {
        const what = command.startsWith("AUTH") ? "the login" : REFUSED[command];
        return `the mail server refused ${what ?? "the connection"}${responseCode ? ` (${responseCode})` : ""}`;
    }
    // Postgres refuses a NUL.
    return message
        .replace(ADDRESS, maskEmail)
        .replace(/\p{C}+/gu, " ")
        .slice(0, MAX_REASON);
}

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
                if (!config)
                    return console.log(`[mail] to ${mail.to}: ${mail.subject}\n${mail.text}`);
                await deliver(config, mail).catch((cause) => {
                    throw new Error(failureReason(cause, config));
                });
            },
            catch: (cause) =>
                new NotifyFailed({
                    reason: cause instanceof Error ? cause.message : "the mail could not be sent",
                }),
        });
    return {
        layer: Layer.succeed(Mailer, { send }),
        configured: async () => (await load()).config !== null,
        invalidate: () => void (cached = undefined),
    };
}
