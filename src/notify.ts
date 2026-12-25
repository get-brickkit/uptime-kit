import { createHmac, randomBytes } from "node:crypto";
import { Context, Data, Effect, Layer } from "effect";
import { SIGNING_FIELD } from "../web/shared/channel-kinds";
import { parseHeaderLines, renderTemplate, type ChannelConfig, type ChannelKind } from "./channels";
import { guardedRequest, TargetRefused, type Net, type RequestOptions } from "./ssrf";

export class NotifyFailed extends Data.TaggedError("NotifyFailed")<{
    readonly reason: string;
    /** A `once` mail that the server took in and never answered for. */
    readonly maybeSent?: boolean;
    /** The mail server refused the recipient or the message with a 5xx: another try gets the same answer. */
    readonly permanent?: boolean;
}> {
    // What Brick stores in the outbox and writes to the log.
    override get message() {
        return this.reason;
    }
}

export interface Notice {
    event: "monitor.down" | "monitor.up" | "location.offline" | "location.online" | "test";
    title: string;
    text: string;
    monitor?: { id: string; name: string; url?: string };
    location?: { id: string; name: string };
    at: number;
}

export interface Mail {
    to: string;
    subject: string;
    text: string;
    headers?: Record<string, string>;
    /** Better lost than twice: wait long for the server's last answer, and say when it may have the mail. */
    once?: boolean;
}

export class Mailer extends Context.Service<
    Mailer,
    { readonly send: (mail: Mail) => Effect.Effect<void, NotifyFailed> }
>()("Mailer") {}

export const MailerConsole = Layer.succeed(Mailer, {
    send: (mail) =>
        Effect.sync(() => console.log(`[mail] to ${mail.to}: ${mail.subject}\n${mail.text}`)),
});

export interface ChannelTarget {
    kind: ChannelKind;
    config: ChannelConfig;
}

export class Notifier extends Context.Service<
    Notifier,
    {
        readonly send: (
            channel: ChannelTarget,
            notice: Notice,
        ) => Effect.Effect<void, NotifyFailed>;
    }
>()("Notifier") {}

export interface Outgoing {
    url: string;
    method: "POST" | "PUT";
    headers: Record<string, string>;
    body: string;
}

const JSON_HEADERS = { "content-type": "application/json" };
const json = (url: string, body: unknown, headers: Record<string, string> = {}): Outgoing => ({
    url,
    method: "POST",
    headers: { ...JSON_HEADERS, ...headers },
    body: JSON.stringify(body),
});

const statusOf = (notice: Notice) =>
    ({
        "monitor.down": "down",
        "monitor.up": "up",
        "location.offline": "offline",
        "location.online": "online",
        test: "test",
    })[notice.event];

/** What a notice is about: one monitor, or one location. */
const subjectOf = (notice: Notice) =>
    notice.location ? `location:${notice.location.id}` : (notice.monitor?.id ?? "test");

/** The key a notice's incident goes by in PagerDuty and Opsgenie, so an up resolves what a down opened. */
const dedupKey = (notice: Notice) =>
    notice.event === "test" ? "uptime-kit:test" : `uptime-kit:${subjectOf(notice)}`;

/** A standard-webhooks signature: `v1,` and the base64 HMAC-SHA256 of `id.timestamp.body` under the secret's key. */
export function signWebhook(secret: string, id: string, timestamp: number, body: string) {
    const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
    return `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
}
export const newSigningSecret = () => `whsec_${randomBytes(32).toString("base64")}`;

export function outgoing(channel: ChannelTarget, notice: Notice): Outgoing[] {
    const c = channel.config;
    const text = `${notice.title}\n${notice.text}`;
    const status = statusOf(notice);
    const down = notice.event === "monitor.down" || notice.event === "location.offline";
    const test = notice.event === "test";
    switch (channel.kind) {
        case "webhook": {
            const body = c.bodyTemplate
                ? renderTemplate(c.bodyTemplate, {
                      "monitor.name": notice.monitor?.name ?? notice.location?.name ?? "",
                      "monitor.url": notice.monitor?.url ?? "",
                      event: notice.event,
                      status,
                      message: notice.text,
                      time: new Date(notice.at).toISOString(),
                  })
                : JSON.stringify(notice);
            const headers: Record<string, string> = { ...JSON_HEADERS };
            for (const [name, value] of parseHeaderLines(c.headers ?? "") ?? [])
                headers[name.toLowerCase()] = value;
            if (c[SIGNING_FIELD]) {
                const id = `${notice.event}-${subjectOf(notice)}-${notice.at}`;
                const timestamp = Math.floor(notice.at / 1000);
                headers["webhook-id"] = id;
                headers["webhook-timestamp"] = String(timestamp);
                headers["webhook-signature"] = signWebhook(c[SIGNING_FIELD], id, timestamp, body);
            }
            return [{ url: c.url!, method: "POST", headers, body }];
        }
        case "slack":
        case "mattermost":
        case "rocketchat":
        case "google_chat":
            return [json(c.url!, { text })];
        case "discord":
            return [json(c.url!, { content: text })];
        case "teams":
            return [
                json(c.url!, {
                    type: "message",
                    attachments: [
                        {
                            contentType: "application/vnd.microsoft.card.adaptive",
                            contentUrl: null,
                            content: {
                                $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
                                type: "AdaptiveCard",
                                version: "1.4",
                                body: [
                                    {
                                        type: "TextBlock",
                                        text: notice.title,
                                        weight: "Bolder",
                                        wrap: true,
                                    },
                                    { type: "TextBlock", text: notice.text, wrap: true },
                                ],
                            },
                        },
                    ],
                }),
            ];
        case "telegram":
            return [
                json(`https://api.telegram.org/bot${c.botToken}/sendMessage`, {
                    chat_id: c.chatId,
                    text,
                    ...(c.threadId ? { message_thread_id: Number(c.threadId) || c.threadId } : {}),
                }),
            ];
        case "pagerduty": {
            const events = "https://events.pagerduty.com/v2/enqueue";
            const key = dedupKey(notice);
            const trigger = json(events, {
                routing_key: c.routingKey,
                event_action: "trigger",
                dedup_key: key,
                payload: {
                    summary: notice.text.slice(0, 1000),
                    source: notice.monitor?.name ?? notice.location?.name ?? "wakebird",
                    severity: test ? "info" : "critical",
                    timestamp: new Date(notice.at).toISOString(),
                },
            });
            const resolve = json(events, {
                routing_key: c.routingKey,
                event_action: "resolve",
                dedup_key: key,
            });
            return down ? [trigger] : test ? [trigger, resolve] : [resolve];
        }
        case "pushover": {
            const priority = Number(c.priority ?? "0");
            const effective = down || test ? priority : Math.min(priority, 0);
            return [
                {
                    url: "https://api.pushover.net/1/messages.json",
                    method: "POST",
                    headers: { "content-type": "application/x-www-form-urlencoded" },
                    body: new URLSearchParams({
                        token: c.appToken!,
                        user: c.userKey!,
                        title: notice.title,
                        message: notice.text,
                        priority: String(effective),
                        ...(effective === 2 ? { retry: "60", expire: "3600" } : {}),
                    }).toString(),
                },
            ];
        }
        case "ntfy":
            return [
                json(
                    c.server!,
                    {
                        topic: c.topic,
                        title: notice.title,
                        message: notice.text,
                        priority: Number(c.priority ?? "3"),
                        tags: [down ? "rotating_light" : "white_check_mark"],
                    },
                    c.token ? { authorization: `Bearer ${c.token}` } : {},
                ),
            ];
        case "gotify":
            return [
                json(
                    `${c.server}/message`,
                    {
                        title: notice.title,
                        message: notice.text,
                        priority: Number(c.priority ?? "5"),
                    },
                    { "x-gotify-key": c.appToken! },
                ),
            ];
        case "matrix": {
            // The transaction id is the notice's own, so a retried delivery is one message, not two.
            const txn = encodeURIComponent(`uk-${notice.event}-${subjectOf(notice)}-${notice.at}`);
            return [
                {
                    url: `${c.homeserver}/_matrix/client/v3/rooms/${encodeURIComponent(c.roomId!)}/send/m.room.message/${txn}`,
                    method: "PUT",
                    headers: { ...JSON_HEADERS, authorization: `Bearer ${c.accessToken}` },
                    body: JSON.stringify({ msgtype: "m.text", body: text }),
                },
            ];
        }
        case "opsgenie": {
            const api =
                c.region === "eu" ? "https://api.eu.opsgenie.com" : "https://api.opsgenie.com";
            const alias = dedupKey(notice);
            const auth = { authorization: `GenieKey ${c.apiKey}` };
            const create = json(
                `${api}/v2/alerts`,
                {
                    message: notice.title.slice(0, 130),
                    alias,
                    description: notice.text,
                    priority: "P1",
                },
                auth,
            );
            const close = json(
                `${api}/v2/alerts/${encodeURIComponent(alias)}/close?identifierType=alias`,
                { note: notice.text },
                auth,
            );
            return down ? [create] : test ? [create, close] : [close];
        }
        case "email":
            return [];
    }
}

type Requester = (net: Net, url: string, options: RequestOptions) => Promise<{ status: number }>;

const post = (net: Net, request: Requester, out: Outgoing) =>
    Effect.tryPromise({
        try: async (signal) => {
            const answer = await request(net, out.url, {
                method: out.method,
                body: out.body,
                headers: out.headers,
                signal,
            });
            if (answer.status < 200 || answer.status > 299)
                throw new Error(`answered HTTP ${answer.status}`);
        },
        catch: (cause) => {
            if (
                cause instanceof TargetRefused ||
                (cause instanceof Error && cause.message.startsWith("answered"))
            )
                return new NotifyFailed({ reason: cause.message });
            // The error's own words can hold the address or a header. Its code cannot.
            const code = (cause as { code?: unknown }).code;
            return new NotifyFailed({
                reason:
                    typeof code === "string"
                        ? `the request failed (${code})`
                        : "the request failed",
            });
        },
    }).pipe(
        Effect.timeout(10_000),
        Effect.catchTag("TimeoutError", () =>
            Effect.fail(new NotifyFailed({ reason: "timed out after 10s" })),
        ),
    );

export const notifierLayer = (net: Net, request: Requester = guardedRequest) =>
    Layer.effect(
        Notifier,
        Effect.gen(function* () {
            const mailer = yield* Mailer;
            return {
                send: (channel, notice) =>
                    channel.kind === "email"
                        ? mailer.send({
                              to: channel.config.email!,
                              subject: notice.title,
                              text: notice.text,
                          })
                        : Effect.forEach(
                              outgoing(channel, notice),
                              (out) => post(net, request, out),
                              { discard: true },
                          ),
            };
        }),
    );

export const describeDuration = (ms: number) => {
    const minutes = Math.round(ms / 60_000);
    if (minutes < 1) return `${Math.max(1, Math.round(ms / 1000))}s`;
    if (minutes < 120) return `${minutes} min`;
    return `${Math.round(minutes / 60)} h`;
};

export const downNotice = (
    monitor: { id: string; name: string; url?: string },
    reason: string,
    at: number,
): Notice => ({
    event: "monitor.down",
    title: `[DOWN] ${monitor.name}`,
    text: `${monitor.name} is down: ${reason}`,
    monitor,
    at,
});

export const upNotice = (
    monitor: { id: string; name: string; url?: string },
    durationMs: number,
    at: number,
): Notice => ({
    event: "monitor.up",
    title: `[UP] ${monitor.name}`,
    text: `${monitor.name} is back up after ${describeDuration(durationMs)}.`,
    monitor,
    at,
});

export const testNotice = (at: number): Notice => ({
    event: "test",
    title: "[TEST] Wakebird",
    text: "This is a test notification. If you can read it, the channel works.",
    at,
});

export const offlineNotice = (
    location: { id: string; name: string },
    since: number,
    upgrade: boolean,
    at: number,
): Notice => ({
    event: "location.offline",
    title: `[OFFLINE] ${location.name}`,
    text: `The location ${location.name} stopped calling ${describeDuration(at - since)} ago. The monitors it checks wait for its answer for up to 10 minutes, and then go by their other locations.${
        upgrade ? " It runs another version than the server: upgrade it." : ""
    }`,
    location,
    at,
});

export const onlineNotice = (location: { id: string; name: string }, at: number): Notice => ({
    event: "location.online",
    title: `[ONLINE] ${location.name}`,
    text: `The location ${location.name} is calling again.`,
    location,
    at,
});
