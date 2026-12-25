import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import Mail from "nodemailer/lib/mailer";
import SMTPTransport from "nodemailer/lib/smtp-transport";
import { Mailer, NotifyFailed, type Mail as Message } from "./notify";
import { instanceSettings } from "./schema";
import { openSocket, resolveAllowed, TargetRefused, type Net } from "./ssrf";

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
    createTransport?: typeof smtpTransport;
}

// What nodemailer's own `createTransport` does for SMTP. Its module also loads the pool, SES, sendmail and more.
const smtpTransport = (options: SMTPTransport.Options) =>
    new Mail(new SMTPTransport(options), options);

const TTL_MS = 30_000;
const CONNECT_MS = 10_000;
// Docker kills a container 10 seconds after it asks it to stop.
const STOP_MS = 3_000;

type Words = Record<string, string>;
const LATER = "try again later";
const FULL = "the mailbox is full";
const TOO_BIG = "the mail is too big";
const TOO_MANY = "too many mails, try again later";
const DENIED = "relay or access denied";
const NOT_ALLOWED = "the address is not allowed";
const SPAM = "refused as spam or against its rules";
const NO_LOGIN_MATCH = "wrong user or password";
const APP_PASSWORD = "it wants an app password";

// The most exact key wins: both codes, the enhanced one (RFC 3463) with its class or without, the reply code with the
// enhanced one's subject, the reply code.
const COMMON: Words = {
    "1.1": "no such mailbox",
    "1.2": "domain not found",
    "1.3": "the address is not valid",
    "1.7": "the sender's address is not valid",
    "1.8": "the sender's domain was not found",
    "1.10": "the domain takes no mail",
    "2.1": "the mailbox is switched off",
    "4.2.1": TOO_MANY,
    "2.2": FULL,
    "2.3": TOO_BIG,
    "3.1": "the mail server's disk is full",
    "3.4": TOO_BIG,
    "4.5": TOO_MANY,
    "7.1": DENIED,
    "4.7.1": LATER,
    // How Postfix refuses to relay. Greylisting answers 450 or 451.
    "454 4.7.1": DENIED,
    "7.23": "the sender's domain does not allow this mail server",
    "7.26": "the sender's domain does not allow this mail server",
    "7.28": TOO_MANY,
    "550 5.7": "refused by the server's policy, or relay denied",
    421: "busy or too many mails, try again later",
    450: LATER,
    451: LATER,
    452: "the mailbox is full or too many mails",
    530: "it wants a login or a secure connection first",
    552: "the mailbox is full or the mail is too big",
    553: NOT_ALLOWED,
    554: DENIED,
};
const STEPS: Record<string, { what: string; words: Words }> = {
    AUTH: {
        what: "the login",
        words: {
            "7.8": NO_LOGIN_MATCH,
            "7.9": APP_PASSWORD,
            "7.139": "this kind of login is switched off",
            421: LATER,
            454: LATER,
            530: "it wants a secure connection first",
            534: APP_PASSWORD,
            535: NO_LOGIN_MATCH,
            538: "it wants a secure connection first",
        },
    },
    "MAIL FROM": { what: "the sender", words: { ...COMMON, 550: NOT_ALLOWED } },
    "RCPT TO": {
        what: "the recipient",
        words: { ...COMMON, 550: "no such mailbox, or relay denied" },
    },
    DATA: {
        what: "the message",
        words: { ...COMMON, "7.0": SPAM, "7.1": SPAM, "550 5.7": SPAM, 550: SPAM, 554: SPAM },
    },
};
const CONNECTION = { what: "the connection", words: COMMON };
const REPLY = /^(\d{3})(?=[\s-]|$)(?:[ -](\d\.\d{1,3}\.\d{1,3})(?=\s|$))?/;

/**
 * Why a mail was not sent, in our words. A reply can repeat the password or the mail, and hiding it only then would
 * tell whoever chose the recipient that a guess was right. So nothing but its codes is read.
 */
function failureReason(cause: unknown): string {
    if (cause instanceof TargetRefused) return "the mail server's address is private or reserved";
    const {
        name,
        response,
        command = "",
        code,
        originalCode = code,
    } = cause as Error & {
        response?: string;
        command?: string;
        code?: string;
        originalCode?: string;
    };
    if (response) {
        const { what, words } = STEPS[command.startsWith("AUTH") ? "AUTH" : command] ?? CONNECTION;
        const [, basic = "", enhanced = ""] = REPLY.exec(response) ?? [];
        const codes = [basic, enhanced].filter(Boolean).join(" ");
        const why =
            words[codes] ??
            words[enhanced] ??
            words[enhanced.slice(2)] ??
            words[`${basic} ${enhanced.slice(0, 3)}`] ??
            words[basic];
        const detail = [codes, why].filter(Boolean).join(", ");
        return `the mail server refused ${what}${detail && ` (${detail})`}`;
    }
    // openSocket's own limit ends in a TimeoutError, whose code is a number.
    if (name === "TimeoutError" || originalCode === "ETIMEDOUT")
        return "the mail server did not answer in time";
    if (originalCode === "EABORT") return "the app stopped before the mail server answered";
    if (originalCode === "ECONNECTION") return "the mail server closed the connection";
    if (originalCode === "EAUTH") return "the mail settings have a user but no password";
    if (originalCode === "EENVELOPE") return "the sender or the recipient address is not valid";
    const secure = /TLS|SSL|CERT|SIGNATURE|EPROTO$/.test(originalCode ?? "");
    return `${secure ? "the secure connection to the mail server failed" : "the mail server could not be reached"}${originalCode ? ` (${originalCode})` : ""}`;
}

export function createMailer({
    db,
    secret,
    net,
    selfHosted,
    env = process.env,
    createTransport = smtpTransport,
}: MailerOptions) {
    let cached: { until: number; config: Smtp | null; error?: string } | undefined;
    const stopping = new AbortController();

    const load = async () => {
        if (cached && cached.until > Date.now()) return cached;
        let config: Smtp | null = null;
        let error: string | undefined;
        const [row] = selfHosted
            ? await db
                  .select()
                  .from(instanceSettings)
                  .where(eq(instanceSettings.id, SETTINGS_ID))
                  .catch((cause: unknown) => {
                      console.error("[mail] Could not read the mail settings:", cause);
                      throw new Error("the mail settings could not be read");
                  })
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

    const deliver = async (smtp: Smtp, { once, ...mail }: Message) => {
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
        const cut = new AbortController();
        // A mail that is retried would arrive twice if it was cut after it was handed over.
        const onStop = () => void ((once || !left) && cut.abort());
        stopping.signal.addEventListener("abort", onStop);
        if (stopping.signal.aborted) onStop();
        try {
            await transport.sendMail({ from: smtp.from, ...mail, signal: cut.signal });
        } catch (cause) {
            // No response code after the message left: the server may well have it. A refusal has one.
            const { responseCode = 0, command = "" } = cause as {
                responseCode?: number;
                command?: string;
            };
            const maybeSent = once && left && !responseCode;
            const permanent = responseCode >= 500 && ["RCPT TO", "DATA"].includes(command);
            // The recipient is fine, so it is something in the mail.
            const rejected = responseCode >= 500 && command === "DATA";
            const told = left && !responseCode ? "maybe" : undefined;
            throw Object.assign(cause as Error, { maybeSent, permanent, rejected, told });
        } finally {
            stopping.signal.removeEventListener("abort", onStop);
            transport.close();
        }
    };

    const send = (mail: Message) =>
        Effect.tryPromise({
            try: async () => {
                const { config, error } = await load();
                if (error) throw new Error(error);
                if (!config)
                    return console.log(`[mail] to ${mail.to}: ${mail.subject}\n${mail.text}`);
                await deliver(config, mail).catch((cause) => {
                    const { maybeSent, permanent, rejected, told } = cause as Partial<NotifyFailed>;
                    throw Object.assign(new Error(failureReason(cause)), {
                        maybeSent,
                        permanent,
                        rejected,
                        told,
                    });
                });
            },
            catch: (cause) =>
                new NotifyFailed({
                    reason: cause instanceof Error ? cause.message : "the mail could not be sent",
                    maybeSent: (cause as Partial<NotifyFailed>).maybeSent,
                    permanent: (cause as Partial<NotifyFailed>).permanent,
                    rejected: (cause as Partial<NotifyFailed>).rejected,
                    told: (cause as Partial<NotifyFailed>).told,
                }),
        });
    return {
        layer: Layer.succeed(Mailer, { send }),
        configured: async () => {
            const { config, error } = await load();
            return config !== null || error !== undefined;
        },
        ready: async () => {
            const { config, error } = await load();
            return config !== null && !error;
        },
        invalidate: () => void (cached = undefined),
        /** The app stops only when its last delivery ends: cuts the mails still waiting for a server after a moment. */
        stop: () => void setTimeout(() => stopping.abort(), STOP_MS).unref(),
    };
}
