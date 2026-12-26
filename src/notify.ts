import { createHmac, randomBytes } from "node:crypto";
import { Clock, Context, Data, Effect, Layer } from "effect";
import { SIGNING_FIELD } from "../web/shared/channel-kinds";
import { isUnreadable } from "../web/shared/status-page";
import {
    appriseUrls,
    parseHeaderLines,
    renderTemplate,
    type ChannelConfig,
    type ChannelKind,
} from "./channels";
import { cut, listNames, shorten } from "./logic";
import { retryAfter } from "./pace";
import { guardedRequest, TargetRefused, type Net, type RequestOptions } from "./ssrf";

export class NotifyFailed extends Data.TaggedError("NotifyFailed")<{
    readonly reason: string;
    /** A `once` mail that the server took in and never answered for. */
    readonly maybeSent?: boolean;
    /** The mail server refused the recipient or the message with a 5xx: another try gets the same answer. */
    readonly permanent?: boolean;
    /** The service takes no more calls for now (429). It may say for how many ms, and that has no limit yet. */
    readonly limited?: { readonly waitMs: number | undefined };
    /** The service does not take this message (400, 413 or 422, or a mail server's 5xx to the mail itself), so something in it may be wrong. */
    readonly rejected?: boolean;
    /** The service answered with a 5xx. */
    readonly broken?: boolean;
    /**
     * Another try may repeat the alert. "maybe": it was sent, and no answer came in time. "some": an Apprise configuration
     * told only some of its services.
     */
    readonly told?: "some" | "maybe";
}> {
    // What Brick stores in the outbox and writes to the log.
    override get message() {
        return this.reason;
    }
}

export interface Notice {
    event:
        | "monitor.down"
        | "monitor.up"
        | "location.offline"
        | "location.online"
        | "location.broken"
        | "test";
    title: string;
    text: string;
    monitor?: { id: string; name: string; url?: string };
    /** One message for several monitors, and what tells it from the next one. */
    many?: string;
    location?: { id: string; name: string };
    at: number;
    reminder?: boolean;
    /** Takes the place of an earlier down notice, which may have been acknowledged. */
    replaces?: boolean;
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
    name?: string;
    kind: ChannelKind;
    config: ChannelConfig;
}

export class Notifier extends Context.Service<
    Notifier,
    {
        readonly send: (
            channel: ChannelTarget,
            notice: Notice,
            /** A request is on its way. */
            onSent?: () => void,
        ) => Effect.Effect<void, NotifyFailed>;
    }
>()("Notifier") {}

/** Programs read these, and need one alert for each monitor. People read the others, and get one for many. */
const PROGRAMS: ReadonlySet<ChannelKind> = new Set(["pagerduty", "opsgenie", "webhook", "apprise"]);
export const readerOf = (kind: ChannelKind) => (PROGRAMS.has(kind) ? "programs" : "people");

export interface Outgoing {
    url: string;
    method: "POST" | "PUT";
    headers: Record<string, string>;
    body: string;
    /** For a service whose status code alone does not say the notice went out: why it did not, or null. */
    verify?: (status: number, body: string) => string | null;
    timeoutMs?: number;
    /** One request for several services, which are all told again when it is repeated. */
    several?: boolean;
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
        "location.broken": "broken",
        test: "test",
    })[notice.event];

const subjectOf = (notice: Notice) =>
    notice.location
        ? `location:${notice.location.id}`
        : (notice.monitor?.id ?? notice.many ?? "test");

/** The key a notice's incident goes by in PagerDuty and Opsgenie, so an up resolves what a down opened. */
const dedupKey = (notice: Notice) =>
    notice.event === "test"
        ? "uptime-kit:test"
        : // Nothing closes a broken check's alert, so the next one must not fold into it.
          `uptime-kit:${subjectOf(notice)}${notice.event === "location.broken" ? `:broken:${notice.at}` : ""}`;

/** A standard-webhooks signature: `v1,` and the base64 HMAC-SHA256 of `id.timestamp.body` under the secret's key. */
export function signWebhook(secret: string, id: string, timestamp: number, body: string) {
    const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
    return `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
}
export const newSigningSecret = () => `whsec_${randomBytes(32).toString("base64")}`;

const APPRISE_ANSWERS: Record<number, string> = {
    204: "nothing is saved under that key",
    400: "Apprise refused the URL or the tag",
    401: "the login is missing or wrong",
    403: "the server does not allow this",
    404: "no configuration under that key, or not an Apprise API server",
    424: "a service failed, or no tag matched",
};

/**
 * The warnings of Apprise 2.4.0 after which a test still passes. Any other warning or error fails it: too many say
 * that an entry was skipped to list those instead.
 */
const APPRISE_HARMLESS =
    /^(Unknown timezone specified|Ignored invalid (timezone|language|body_format)|The language specified|Language detection failure|(Ignored|Invalid) asset (key|value)|Template entry .* is defined but not referenced|Invalid (retry|wait) value specified|Matrix E2EE (automatic device verification|verified device state)|Unsupported (format|overflow mode) specified|The specified Bark sound .* was not found|Attempt \d+\/\d+ for .* failed; trying again|(Discord|Revolt|Fluxer) rate limiting in effect|Matrix server requested we throttle back \d)|payload trimmed to stay within/;

/**
 * Apprise answers 200 when it skips an entry it cannot read, and only logs it. A retry cannot repair a saved entry and
 * would send the alert again to every service that works, so an alert counts as sent and the warning goes to the log.
 * A test fails on it, because then a person is looking. Apprise's lines hold URLs, so none of them is passed on.
 */
const appriseAnswer = (test: boolean, name: string) => (status: number, body: string) => {
    if (status !== 200) {
        const why = APPRISE_ANSWERS[status];
        return `answered HTTP ${status}${why ? `: ${why}` : ""}`;
    }
    let answer: { error?: unknown; details?: unknown } | null = null;
    try {
        answer = JSON.parse(body);
    } catch {}
    if (typeof answer !== "object" || answer === null || Array.isArray(answer))
        return "answered HTTP 200, but not as an Apprise API server does";
    const warned =
        Array.isArray(answer.details) &&
        answer.details.some(
            (line) =>
                /^(WARNING|ERROR|CRITICAL)$/.test(String(line?.[0])) &&
                !(test && line[0] === "WARNING" && APPRISE_HARMLESS.test(String(line[2]))),
        );
    if (answer.error || (test && warned))
        return "answered HTTP 200, but Apprise reported an error or skipped an entry";
    if (warned)
        console.warn(
            `[notify] channel "${name}": Apprise took the alert and also logged a warning. Send a test to the channel: it fails if the warning needs a fix.`,
        );
    return null;
};

/** Slack reads `<!channel>` and `<@U1>` as mentions, and asks for these three to be escaped. It shows them as they were. */
const slackText = (text: string) =>
    text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
/**
 * A name such as `@all` must not call anybody. These services have no switch for that, so a space without a width
 * follows the sign. An email address and a link stay as they are.
 */
const withoutMentions = (text: string) =>
    text
        .replace(/(?<![a-zA-Z0-9]|https?:\/\/\S*\/)@(?=\w)/g, "@\u200b")
        .replace(/<(?=[!@]|users\/)/g, "<\u200b");

export function outgoing(channel: ChannelTarget, notice: Notice, now = Date.now()): Outgoing[] {
    const c = channel.config;
    const text = `${notice.title}\n${notice.text}`;
    const status = statusOf(notice);
    const down = ["monitor.down", "location.offline", "location.broken"].includes(notice.event);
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
                : JSON.stringify({ ...notice, reminder: undefined, replaces: undefined });
            const headers: Record<string, string> = { ...JSON_HEADERS };
            for (const [name, value] of parseHeaderLines(c.headers ?? "") ?? [])
                headers[name.toLowerCase()] = value;
            if (c[SIGNING_FIELD]) {
                const id = `${notice.event}-${subjectOf(notice)}-${notice.at}`;
                // Of this try: receivers refuse one that is some minutes old, and the alert may have waited.
                const timestamp = Math.floor(now / 1000);
                headers["webhook-id"] = id;
                headers["webhook-timestamp"] = String(timestamp);
                headers["webhook-signature"] = signWebhook(c[SIGNING_FIELD], id, timestamp, body);
            }
            return [{ url: c.url!, method: "POST", headers, body }];
        }
        case "slack":
            return [json(c.url!, { text: slackText(text) })];
        case "mattermost":
        case "rocketchat":
        case "google_chat":
            return [json(c.url!, { text: withoutMentions(text) })];
        case "discord":
            return [json(c.url!, { content: text, allowed_mentions: { parse: [] } })];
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
                    text: withoutMentions(text),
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
                    summary: cut(notice.text, 1000),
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
            // The key stays the same, and an alert that is open does not page again. So the old one is closed first.
            return down
                ? notice.replaces
                    ? [resolve, trigger]
                    : [trigger]
                : test
                  ? [trigger, resolve]
                  : [resolve];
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
                    body: JSON.stringify({ msgtype: "m.text", body: text, "m.mentions": {} }),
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
                    message: cut(notice.title, 130),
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
            return down
                ? notice.replaces
                    ? [close, create]
                    : [create]
                : test
                  ? [create, close]
                  : [close];
        }
        case "apprise": {
            const message = {
                title: notice.title,
                body: notice.text,
                type: test ? "info" : !down ? "success" : notice.reminder ? "warning" : "failure",
                format: "text",
            };
            const headers = {
                accept: "application/json",
                "x-apprise-log-level": "warning",
                ...(c.login
                    ? { authorization: `Basic ${Buffer.from(c.login).toString("base64")}` }
                    : {}),
            };
            const send = (path: string, body: unknown): Outgoing => ({
                ...json(`${c.server}${path}`, body, headers),
                verify: appriseAnswer(test, channel.name ?? "Apprise"),
                // Before the time of the whole channel is over, which does not say whether the request was sent.
                timeoutMs: APPRISE_LIMIT_MS - 250,
            });
            // One request per URL: together, Apprise skips a URL it cannot read and still answers 200.
            return c.key
                ? [
                      {
                          ...send(`/notify/${c.key}`, {
                              ...message,
                              ...(c.tag ? { tag: c.tag } : {}),
                          }),
                          several: true,
                      },
                  ]
                : appriseUrls(c.urls ?? "").map((urls) => send("/notify", { ...message, urls }));
        }
        case "email":
            return [];
    }
}

type Requester = (
    net: Net,
    url: string,
    options: RequestOptions,
) => Promise<{ status: number; body?: string; retryAfter?: string }>;

const post = (net: Net, request: Requester, out: Outgoing, onSent?: () => void) => {
    const limit = out.timeoutMs ?? 10_000;
    let sent = false;
    return Effect.tryPromise({
        try: async (signal) => {
            const answer = await request(net, out.url, {
                method: out.method,
                body: out.body,
                headers: out.headers,
                readBody: (status) => out.verify !== undefined || status === 429,
                signal,
                onSent: () => {
                    sent = true;
                    onSent?.();
                },
            });
            if (answer.status === 429)
                throw new NotifyFailed({
                    reason: "answered HTTP 429: too many messages",
                    limited: {
                        waitMs: retryAfter(answer.retryAfter, answer.body ?? "", Date.now()),
                    },
                });
            const problem = out.verify
                ? out.verify(answer.status, answer.body ?? "")
                : answer.status < 200 || answer.status > 299
                  ? `answered HTTP ${answer.status}`
                  : null;
            if (problem) throw new Error(problem);
        },
        catch: (cause) => {
            if (cause instanceof NotifyFailed) return cause;
            if (
                cause instanceof TargetRefused ||
                (cause instanceof Error && cause.message.startsWith("answered"))
            )
                return new NotifyFailed({
                    reason: cause.message,
                    rejected: /^answered HTTP (400|413|422)$/.test(cause.message),
                    broken: /^answered HTTP 5/.test(cause.message),
                    told:
                        out.several && cause.message.startsWith("answered HTTP 424")
                            ? "some"
                            : undefined,
                });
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
        Effect.timeout(limit),
        Effect.catchTag("TimeoutError", () =>
            Effect.fail(
                new NotifyFailed({
                    reason: `timed out after ${Math.round(limit / 1000)}s`,
                    told: sent ? "maybe" : undefined,
                }),
            ),
        ),
    );
};

export const APPRISE_AT_ONCE = 5;
export const APPRISE_LIMIT_MS = 15_000;

/** Runs a send only while its channel still has time, so hanging URLs cannot hold a send slot for long. */
export const within = (
    deadline: number,
    send: (onSent: () => void) => Effect.Effect<void, NotifyFailed>,
) => {
    let sent = false;
    const late = Effect.suspend(() =>
        Effect.fail(
            new NotifyFailed({
                reason: `no answer in the ${APPRISE_LIMIT_MS / 1000}s the channel has`,
                told: sent ? "maybe" : undefined,
            }),
        ),
    );
    return Effect.flatMap(Clock.currentTimeMillis, (now) =>
        now < deadline
            ? Effect.timeoutOrElse(
                  send(() => (sent = true)),
                  { duration: deadline - now, orElse: () => late },
              )
            : late,
    );
};

/** Sends every request even when one fails, so a dead Apprise URL does not silence the ones after it. */
const postAll = (net: Net, request: Requester, outs: Outgoing[], onSent?: () => void) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
        Effect.forEach(
            outs,
            (out, i) =>
                within(now + APPRISE_LIMIT_MS, (mark) =>
                    post(net, request, out, () => {
                        mark();
                        onSent?.();
                    }),
                ).pipe(
                    Effect.as(null),
                    Effect.catchTag("NotifyFailed", (e) =>
                        Effect.succeed({
                            limited: e.limited,
                            told: e.told,
                            reason: outs.length > 1 ? `URL ${i + 1}: ${e.reason}` : e.reason,
                        }),
                    ),
                ),
            { concurrency: APPRISE_AT_ONCE },
        ),
    ).pipe(
        Effect.flatMap((results) => {
            const failed = results.filter((result) => result !== null);
            return failed.length
                ? Effect.fail(
                      new NotifyFailed({
                          reason: failed.map((e) => e.reason).join("; "),
                          limited: failed.every((e) => e.limited) ? failed[0]!.limited : undefined,
                          told: failed[0]!.told,
                      }),
                  )
                : Effect.void;
        }),
    );

export const notifierLayer = (net: Net, request: Requester = guardedRequest) =>
    Layer.effect(
        Notifier,
        Effect.gen(function* () {
            const mailer = yield* Mailer;
            return {
                send: (channel, notice, onSent) =>
                    channel.kind === "email"
                        ? mailer.send({
                              to: channel.config.email!,
                              subject: notice.title,
                              text: notice.text,
                          })
                        : channel.kind === "apprise"
                          ? postAll(net, request, outgoing(channel, notice), onSent)
                          : Effect.forEach(
                                outgoing(channel, notice),
                                (out) => post(net, request, out, onSent),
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

/** Such as "14:05 UTC", with the date when that was another day. */
const timeOf = (at: number, now: number) => {
    const [day, time] = new Date(at).toISOString().split("T") as [string, string];
    const today = new Date(now).toISOString().startsWith(day);
    return `${time.slice(0, 5)} UTC${today ? "" : ` on ${day}`}`;
};
/** An alert older than this says when it was, for it may be over. */
const LATE_MS = 5 * 60_000;
const lateAt = (at: number, now: number, when = at) =>
    now - at > LATE_MS ? timeOf(when, now) : null;

export const downNotice = (
    monitor: { id: string; name: string; url?: string },
    reason: string,
    at: number,
    {
        reminder = false,
        since = at,
        now = at,
    }: { reminder?: boolean; since?: number; now?: number } = {},
): Notice => {
    const { name } = monitor;
    const late = lateAt(at, now, reminder ? at : since);
    const unreadable = isUnreadable(reason);
    const text = unreadable
        ? late
            ? `${name}, at ${late}: ${reason}. This does not mean that the service was down.`
            : `${name}: ${reason}. This does not mean that the service is down.`
        : late
          ? `${name} ${reminder ? "was still down" : "went down"} at ${late}: ${reason}`
          : `${name} is down: ${reason}${reminder ? " (still down)" : ""}`;
    return {
        ...(reminder ? { reminder } : {}),
        event: "monitor.down",
        title: `${unreadable ? "[NO ANSWER]" : "[DOWN]"} ${name}`,
        text,
        monitor,
        at,
    };
};

export const upNotice = (
    monitor: { id: string; name: string; url?: string },
    durationMs: number,
    at: number,
    { note = "", reason = "" }: { note?: string; reason?: string } = {},
    now = at,
): Notice => {
    const { name } = monitor;
    const late = lateAt(at, now);
    const after = `after ${describeDuration(durationMs)}`;
    const end = note ? ` ${note}.` : "";
    return {
        event: "monitor.up",
        title: `[UP] ${name}`,
        text: isUnreadable(reason)
            ? late
                ? `${name}: the status page could be read again at ${late}, ${after}, and reported no outage.`
                : `${name}: the status page can be read again ${after}, and reports no outage.`
            : late
              ? `${name} came back up at ${late}, ${after}.${end}`
              : `${name} is back up ${after}.${end}`,
        monitor,
        at,
    };
};

const MOST_NAMES = 20;
/** With the rest of the message it stays under 1,024 characters, the least that a service takes (Pushover). */
const MOST_TEXT = 1000;
const NAME_LENGTH = 60;

/** "a, b and 78 more", and how many it names. */
const shortList = (names: readonly string[], room: number) => {
    const shown: string[] = [];
    for (const name of names) {
        const short = shorten(name, NAME_LENGTH);
        if (shown.length === MOST_NAMES || (shown.length > 0 && short.length + 2 > room)) break;
        room -= short.length + 2;
        shown.push(short);
    }
    const rest = names.length - shown.length;
    const text =
        rest > 0
            ? `${shown.join(", ")} and ${rest} more`
            : `${shown.slice(0, -1).join(", ")}${shown.length > 1 ? " and " : ""}${shown.at(-1)}`;
    return { text, count: shown.length };
};
const counted = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`);

const STATES = {
    down: {
        tag: "[DOWN]",
        says: (n: number) => counted(n, "monitor went down", "monitors went down"),
    },
    unreadable: {
        tag: "[NO ANSWER]",
        says: (n: number) =>
            counted(n, "status page could not be read", "status pages could not be read"),
    },
    up: {
        tag: "[UP]",
        says: (n: number) => counted(n, "monitor came back up", "monitors came back up"),
    },
    readable: {
        tag: "[ANSWERS AGAIN]",
        says: (n: number) =>
            `${counted(n, "status page", "status pages")} could be read again, with no outage`,
    },
    quiet: {
        tag: "[NO REPEAT]",
        says: (n: number) =>
            `${counted(n, "monitor", "monitors")} had alerts that were dropped without a repeat or a resolved notice. This does not mean that ${n === 1 ? "it is" : "they are"} back up`,
    },
};
/** Where a monitor is now. `readable` and `quiet` end an outage too, and are no recovery. */
export type MonitorState = keyof typeof STATES;
const ORDER = Object.keys(STATES) as MonitorState[];

/** Of the end of an outage. */
export const endedAs = ({ note = "", reason = "" }: { note?: string; reason?: string } = {}) =>
    isUnreadable(reason) ? "readable" : /(^|\. )Dropped after /.test(note) ? "quiet" : "up";

/** One message about many monitors, each with the last that is known. It may have waited, so it speaks of the past. `named` are those it has the names of. */
export const manyNotice = <T extends { name: string; state: MonitorState }>(
    monitors: readonly T[],
    link: string,
    many: string,
    at: number,
): { notice: Notice; named: T[] } => {
    const parts = ORDER.map((state) => ({
        ...STATES[state],
        state,
        of: monitors.filter((m) => m.state === state),
    })).filter((part) => part.of.length > 0);
    const title = parts
        .map((part) => `${part.tag} ${counted(part.of.length, "monitor", "monitors")}`)
        .join(", ");
    const begins = parts.map((part) => `${part.says(part.of.length)}: `);
    const rest =
        [title, ...begins, link].join("\n").length + parts.length * " and 1000 more.".length;
    const lists = parts.map((part) =>
        shortList(
            part.of.map((m) => m.name),
            (MOST_TEXT - rest) / parts.length,
        ),
    );
    return {
        notice: {
            event: parts.some(({ state }) => state === "down" || state === "unreadable")
                ? "monitor.down"
                : "monitor.up",
            title,
            text: [...lists.map(({ text }, i) => `${begins[i]}${text}.`), link].join("\n"),
            many,
            at,
        },
        named: parts.flatMap((part, i) => part.of.slice(0, lists[i]!.count)),
    };
};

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

/** Of the monitors that nothing checks, because the check crashes. It says nothing about what they watch. */
export const brokenNotice = (
    location: { id: string; name: string },
    monitors: readonly string[],
    locations: readonly string[],
    at: number,
    /** For a channel that holds an alert open: no notice says that the check works again. */
    closeByHand = false,
): Notice => ({
    event: "location.broken",
    title: `[NOT CHECKED] ${monitors.length === 1 ? monitors[0] : `${monitors.length} monitors`}`,
    text: `Nothing checks ${listNames(monitors)} now: the check itself broke at ${listNames(locations)}, and no other location answers.${closeByHand ? " Close this alert by hand when it is repaired." : ""} This is a fault in Wakebird and says nothing about what you monitor. The log of the location says why. If the location runs an older version than the server, upgrade it.`,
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
