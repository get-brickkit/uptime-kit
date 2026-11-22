import { BrickError, useService, type Service } from "@brickkit/core";
import { Effect, Schema } from "effect";
import { ApiError, type ReadApi } from "./api";
import { MCP_WRITE_SCOPE } from "./auth";
import { CHANNEL_SPECS } from "./channel-kinds";
import { badgeUrls } from "./badges";
import { MIN_INTERVAL_SEC } from "./logic";
import { LOGO_PATTERN, MAX_CSS_BYTES, MAX_FOOTER } from "./pages";
import { CHANNEL_KINDS, DNS_TYPES, HTTP_METHODS, JSON_OPS, PAGE_THEMES } from "./schema";
import { ImportError, SOURCES, type Importer } from "./import";
import { previewOf } from "./import-plan";
import { configOf, createWriteApi, message, type Call } from "./writes";
import { Actor, type Caller } from "./create-app";

const SLUG = "^[a-z0-9][a-z0-9-]{0,62}$";
const id = (what: string) =>
    Schema.String.check(Schema.isMaxLength(100)).annotate({ description: what });
const ids = (description: string) =>
    Schema.Array(Schema.String.check(Schema.isMaxLength(100)))
        .check(Schema.isMaxLength(100))
        .annotate({ description });
const oneOf = (values: readonly string[]) => Schema.Literals(values);

/** Each kind's settings in a sentence, for the tool descriptions: `ntfy (server, topic, token?, priority?)`. */
const CHANNEL_HELP = CHANNEL_KINDS.map(
    (kind) =>
        `${kind} (${CHANNEL_SPECS[kind].fields
            .map((f) => f.name + (f.required || f.fallback ? "" : "?"))
            .join(", ")})`,
).join("; ");

const MONITOR_FIELDS = {
    name: Schema.optional(
        Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)).annotate({
            description: "Shown in the dashboard. Default: the host name",
        }),
    ),
    intervalSec: Schema.optional(
        Schema.Int.check(
            Schema.isGreaterThanOrEqualTo(MIN_INTERVAL_SEC),
            Schema.isLessThanOrEqualTo(86_400),
        ).annotate({
            description: `Seconds between checks. Default 60, at least ${MIN_INTERVAL_SEC}`,
        }),
    ),
    retries: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(10)).annotate(
            {
                description:
                    "Failed checks in a row tolerated before the monitor is down. Default 1",
            },
        ),
    ),
    timeoutMs: Schema.optional(
        Schema.Int.check(
            Schema.isGreaterThanOrEqualTo(1000),
            Schema.isLessThanOrEqualTo(60_000),
        ).annotate({ description: "Default 10000" }),
    ),
    keyword: Schema.optional(
        Schema.String.check(Schema.isMaxLength(200)).annotate({
            description:
                "http: text the response body must contain (or must not, with keywordMode exclude)",
        }),
    ),
    keywordMode: Schema.optional(oneOf(["include", "exclude"])),
    acceptedStatus: Schema.optional(
        Schema.String.check(Schema.isMaxLength(100)).annotate({
            description:
                "http: accepted status codes and ranges, such as 200-299,301. Default 200-399",
        }),
    ),
    method: Schema.optional(oneOf(HTTP_METHODS)),
    headers: Schema.optional(
        Schema.Array(
            Schema.Struct({
                name: Schema.String.check(Schema.isMaxLength(100)),
                value: Schema.String.check(Schema.isMaxLength(2000)),
            }),
        )
            .check(Schema.isMaxLength(20))
            .annotate({
                description: "http: request headers. Values are secrets and are never shown again",
            }),
    ),
    body: Schema.optional(
        Schema.String.check(Schema.isMaxLength(10_000)).annotate({
            description: "http: the request body",
        }),
    ),
    ignoreTls: Schema.optional(
        Schema.Boolean.annotate({ description: "http, websocket: accept an invalid certificate" }),
    ),
    followRedirects: Schema.optional(
        Schema.Boolean.annotate({ description: "http: follow redirects. Default true" }),
    ),
    invert: Schema.optional(
        Schema.Boolean.annotate({ description: "Upside down: up while the check fails" }),
    ),
    maxResponseMs: Schema.optional(
        Schema.Int.check(
            Schema.isGreaterThanOrEqualTo(0),
            Schema.isLessThanOrEqualTo(60_000),
        ).annotate({ description: "Down when slower than this. 0 is off" }),
    ),
    jsonPath: Schema.optional(
        Schema.String.check(Schema.isMaxLength(200)).annotate({
            description: "http: a value in a JSON body, such as data.status or items[0].ok",
        }),
    ),
    jsonOp: Schema.optional(oneOf(JSON_OPS)),
    jsonExpected: Schema.optional(
        Schema.String.check(Schema.isMaxLength(500)).annotate({
            description: "http: what jsonPath is compared to",
        }),
    ),
    dnsType: Schema.optional(oneOf(DNS_TYPES)),
    dnsServer: Schema.optional(
        Schema.String.check(Schema.isMaxLength(45)).annotate({
            description: "dns: a public resolver IP. Default the system's",
        }),
    ),
    retryIntervalSec: Schema.optional(
        Schema.Int.check(
            Schema.isGreaterThanOrEqualTo(0),
            Schema.isLessThanOrEqualTo(86_400),
        ).annotate({
            description: "Seconds between retries while failing. 0 is the quick default",
        }),
    ),
    resendMinutes: Schema.optional(
        Schema.Int.check(
            Schema.isGreaterThanOrEqualTo(0),
            Schema.isLessThanOrEqualTo(10_080),
        ).annotate({ description: "Alert again every N minutes while down. 0 is off" }),
    ),
    description: Schema.optional(Schema.String.check(Schema.isMaxLength(500))),
    tags: Schema.optional(
        Schema.Array(
            Schema.Struct({
                name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(30)),
                color: Schema.String.annotate({ description: "#rrggbb" }),
            }),
        ).check(Schema.isMaxLength(10)),
    ),
    group: Schema.optional(
        Schema.String.check(Schema.isMaxLength(60)).annotate({
            description: "Monitors with the same group are listed together",
        }),
    ),
    certWarnDays: Schema.optional(
        Schema.Int.check(
            Schema.isGreaterThanOrEqualTo(1),
            Schema.isLessThanOrEqualTo(365),
        ).annotate({ description: "cert: down when fewer days than this are left. Default 14" }),
    ),
    channelIds: Schema.optional(
        ids("Channels (from list_channels) to alert when it goes down or up"),
    ),
};
const GROUPS = Schema.optional(
    Schema.Array(
        Schema.Struct({
            name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
            monitorIds: ids(""),
        }),
    )
        .check(Schema.isMaxLength(50))
        .annotate({ description: "Groups of monitors, each with a name, shown in this order" }),
);
/** What a page's owner sets on its look and access; the same for create and update. */
const PAGE_SETTINGS = {
    logoUrl: Schema.optional(
        Schema.String.check(
            Schema.isPattern(new RegExp(LOGO_PATTERN)),
            Schema.isMaxLength(2000),
        ).annotate({ description: "An https address of a logo for the header. Empty for none" }),
    ),
    footer: Schema.optional(
        Schema.String.check(Schema.isMaxLength(MAX_FOOTER)).annotate({
            description: "Plain text under the page",
        }),
    ),
    customCss: Schema.optional(
        Schema.String.check(Schema.isMaxLength(MAX_CSS_BYTES)).annotate({
            description:
                "CSS for the public page, up to 10 KB. @import, remote url() and backslash escapes are removed",
        }),
    ),
    theme: Schema.optional(oneOf(PAGE_THEMES)),
    showCertExpiry: Schema.optional(
        Schema.Boolean.annotate({
            description: "Show the days left on certificates of cert monitors",
        }),
    ),
    noindex: Schema.optional(
        Schema.Boolean.annotate({ description: "Ask search engines not to list the page" }),
    ),
    password: Schema.optional(
        Schema.String.check(Schema.isMaxLength(200)).annotate({
            description:
                "Ask visitors for this password (6 or more characters; write-only, never shown again). On update, an empty string removes it. A page with a password has no feed",
        }),
    ),
};
const SERVICES_GROUP = (monitorIds: string[]) => [{ name: "Services", monitorIds }];

const writing = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const destructive = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
const reading = { readOnlyHint: true, openWorldHint: false };

/**
 * The MCP tools of the uptime service, one stack for reading and writing. Every tool needs a caller with an
 * organization (the `Signed` middleware refuses anyone else). The tools that change things also need `user.write`,
 * which the `/mcp` route sets for a key with write access or a token with the `monitors:write` scope.
 *
 * A write is not reimplemented here: it calls the service's own resource operations in process (`monitor.create`...),
 * as the caller, so the address checks and own-ids checks of the page apply to an agent too.
 */
export function registerTools({
    service,
    api,
    db,
    baseURL,
    importer,
    run,
}: {
    service: Service<any, any, any>;
    api: ReadApi;
    db: unknown;
    baseURL: string;
    importer: Importer;
    /** Runs an in-process call in the app's runtime: `(effect) => app.runPromise(effect)`. Read only when a tool runs. */
    run: <A>(effect: Effect.Effect<A, unknown, any>) => Promise<A>;
}) {
    const writes = createWriteApi({ db, baseURL });
    const uptime: any = useService(service as any, { from: "mcp" });
    const READ_ONLY = `This connection is read-only. Use an API key with read and write access, or sign in again and allow the ${MCP_WRITE_SCOPE} scope`;

    /** An `ApiError` (a missing monitor, a bad time) as the error the agent is shown, not an internal one. Brick's own failures keep their status. */
    const guard = (work: () => Promise<unknown>) =>
        Effect.tryPromise({
            try: work,
            catch: (cause) =>
                cause instanceof ApiError
                    ? new BrickError({
                          code: cause.code.toUpperCase(),
                          status: cause.status,
                          message: cause.message,
                      })
                    : cause,
        }).pipe(Effect.orDie);

    /** Runs one of the service's operations (`monitor.create`) as the caller. */
    const callOf =
        (caller: Caller): Call =>
        (name, args) =>
            run(
                name
                    .split(".")
                    .reduce(
                        (o, key) => o[key],
                        uptime,
                    )(args)
                    .pipe(Effect.provideService(Actor, caller)),
            );

    /** A tool that only reads. */
    const read = (config: {
        name: string;
        description: string;
        input?: any;
        execute: (args: { input: any; orgId: string; call: Call }) => Promise<unknown>;
    }) =>
        service.tool({
            name: config.name,
            description: config.description,
            annotations: reading,
            input: config.input ?? Schema.Struct({}),
            execute: function* ({ input }: any) {
                const caller = yield* Actor;
                return yield* guard(() =>
                    config.execute({ input, orgId: caller.org.id, call: callOf(caller) }),
                );
            },
        } as any);

    /** A tool that changes things, for a caller that may. `call` runs one of the service's operations as the caller. */
    const write = (config: {
        name: string;
        description: string;
        input: any;
        annotations?: Record<string, boolean>;
        /** Calls per minute and caller. */
        perMinute?: number;
        execute: (args: { input: any; call: Call; orgId: string }) => Promise<unknown>;
    }) =>
        service.tool({
            name: config.name,
            description: config.description,
            annotations: config.annotations ?? writing,
            input: config.input,
            rateLimit: { per: "actor", max: config.perMinute ?? 60, windowMs: 60_000 },
            execute: function* ({ input }: any) {
                const caller = yield* Actor;
                if (!caller.user.write)
                    throw new BrickError({ code: "READ_ONLY", status: 403, message: READ_ONLY });
                return yield* guard(() =>
                    config.execute({ input, call: callOf(caller), orgId: caller.org.id }),
                );
            },
        } as any);

    // READING

    read({
        name: "list_monitors",
        description:
            "List every monitor with its current state (up, down or pending), whether it is paused or in maintenance, uptime over 24 hours and 30 days (percent, null before any check), average response time and the last check. Start here to find a monitor id.",
        execute: ({ orgId }) => api.listMonitors(orgId),
    });
    read({
        name: "get_monitor",
        description:
            "One monitor in detail: its summary plus the last 50 checks, response times over the last 24 hours in 10 minute buckets, daily uptime for 30 days and its recent incidents, and its public badge addresses while badges are on (badges is null otherwise).",
        input: Schema.Struct({ id: id("A monitor id from list_monitors") }),
        execute: ({ input, orgId }) => api.getMonitor(orgId, input.id),
    });
    read({
        name: "list_incidents",
        description:
            "Incidents (periods a monitor was down), newest first, at most 100. Use state open for what is broken right now.",
        input: Schema.Struct({
            state: Schema.optional(oneOf(["open", "all"])),
            since: Schema.optional(
                Schema.String.check(Schema.isMaxLength(40)).annotate({
                    description:
                        "ISO 8601 time. Only incidents that began or ended at or after it.",
                }),
            ),
        }),
        execute: ({ input, orgId }) => api.listIncidents(orgId, input),
    });
    read({
        name: "get_status_page",
        description:
            "A status page by its slug: overall status (operational, degraded, outage, maintenance), the state of each monitor by group, open incidents, maintenance windows and the posts written about incidents.",
        input: Schema.Struct({
            slug: Schema.String.check(Schema.isMaxLength(63)).annotate({
                description: "The page's slug, from the status page address",
            }),
        }),
        execute: ({ input, orgId }) => api.getStatusPage(orgId, input.slug),
    });
    read({
        name: "recent_changes",
        description:
            "State changes since a time, newest first: down, up, maintenance_started and maintenance_ended, each with the monitor. Call it on an interval with the time of your last call to notice what changed.",
        input: Schema.Struct({
            since: Schema.String.check(Schema.isMaxLength(40)).annotate({
                description: "ISO 8601 time, such as 2026-01-31T12:00:00Z",
            }),
        }),
        execute: ({ input, orgId }) => api.recentChanges(orgId, input.since),
    });
    read({
        name: "list_channels",
        description:
            "The notification channels (Slack, Discord, Telegram, Teams, PagerDuty, Pushover, ntfy, Gotify, Matrix, Opsgenie, webhook, email and more) that monitors can alert, with their settings. Secrets (URLs, keys, tokens) are shown only as a hint, such as the host or the last four characters.",
        execute: async ({ call }) => ({ channels: await writes.channel.list(call) }),
    });

    // WRITING

    write({
        name: "create_monitors",
        description:
            "Start monitoring up to 50 addresses at once. Each item needs only a url: https://example.com (checked over HTTP), host:port or tcp://host:port (a TCP connection), ping://host (ICMP ping), ws://host/path (a WebSocket upgrade), or a bare host name (HTTPS). Set type push for a heartbeat monitor (no url; the answer has the address the job must call) and type dns to resolve a name (url is the name; set dnsType). Each is created on its own, so one bad address does not stop the rest; the answer lists an id or an error for every item.",
        input: Schema.Struct({
            monitors: Schema.Array(
                Schema.Struct({
                    url: Schema.optional(
                        Schema.String.check(Schema.isMaxLength(2048)).annotate({
                            description:
                                "What to watch. Not needed for push. ping://host or a bare host with type ping; a host name with type dns; ws:// or wss:// for websocket",
                        }),
                    ),
                    type: Schema.optional(
                        oneOf(["http", "tcp", "cert", "ping", "dns", "push", "websocket"]),
                    ),
                    ...MONITOR_FIELDS,
                }),
            ).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
            channelIds: Schema.optional(
                ids("Channels to alert for every monitor that has no channelIds of its own"),
            ),
        }),
        perMinute: 20,
        execute: async ({ input, call }) => {
            // One at a time, so a failure names its own item.
            const results: Record<string, unknown>[] = [];
            for (const spec of input.monitors)
                try {
                    results.push({
                        url: spec.url ?? spec.type,
                        ok: true,
                        ...(await writes.monitor.create(call, {
                            ...spec,
                            channelIds: spec.channelIds ?? input.channelIds,
                        })),
                    });
                } catch (cause) {
                    results.push({ url: spec.url ?? spec.type, ok: false, error: message(cause) });
                }
            return { results };
        },
    });
    write({
        name: "update_monitor",
        description:
            "Change a monitor's settings. Send only what changes. Use pause_monitor to pause or resume it.",
        input: Schema.Struct({
            id: id("A monitor id from list_monitors"),
            url: Schema.optional(
                Schema.String.check(Schema.isMaxLength(2048)).annotate({
                    description: "The new address (http and cert)",
                }),
            ),
            host: Schema.optional(
                Schema.String.check(Schema.isMaxLength(253)).annotate({
                    description: "The new host (tcp)",
                }),
            ),
            port: Schema.optional(
                Schema.Int.check(
                    Schema.isGreaterThanOrEqualTo(1),
                    Schema.isLessThanOrEqualTo(65535),
                ).annotate({ description: "The new port (tcp)" }),
            ),
            ...MONITOR_FIELDS,
        }),
        annotations: { ...writing, idempotentHint: true },
        execute: async ({ input: { id, ...data }, call }) => {
            await writes.monitor.update(call, id, data);
            return { ok: true, id };
        },
    });
    write({
        name: "pause_monitor",
        description: "Pause a monitor (no checks, no alerts) or resume it.",
        input: Schema.Struct({
            id: id("A monitor id from list_monitors"),
            paused: Schema.optional(
                Schema.Boolean.annotate({
                    description: "true pauses (the default), false resumes",
                }),
            ),
        }),
        annotations: { ...writing, idempotentHint: true },
        execute: async ({ input, call }) => {
            const paused = input.paused ?? true;
            await writes.monitor.update(call, input.id, { paused });
            return { ok: true, id: input.id, paused };
        },
    });
    write({
        name: "delete_monitor",
        description: "Delete a monitor for good, with its check history and incidents.",
        input: Schema.Struct({ id: id("A monitor id from list_monitors") }),
        annotations: destructive,
        execute: async ({ input, call }) => {
            await writes.monitor.remove(call, input.id);
            return { ok: true, id: input.id };
        },
    });
    write({
        name: "check_monitor_now",
        description:
            "Probe a monitor right now, record the result and return it (ok, status, response time, error). Limited to 30 a minute.",
        input: Schema.Struct({ id: id("A monitor id from list_monitors") }),
        annotations: { ...writing, openWorldHint: true },
        execute: ({ input, call }) => writes.monitor.checkNow(call, input.id),
    });
    write({
        name: "create_channel",
        description: `Add a notification channel. Pass its id in channelIds of create_monitors or update_monitor to get alerts. setup_monitoring does this for you. Settings by kind: ${CHANNEL_HELP}. For a kind with one required setting (slack, discord, teams, google_chat, mattermost, rocketchat: url; email: email; pagerduty: routingKey) you may pass target instead of config. Secrets are never shown again.`,
        input: Schema.Struct({
            kind: oneOf(CHANNEL_KINDS),
            config: Schema.optional(
                Schema.Record(Schema.String, Schema.String.check(Schema.isMaxLength(4000)))
                    .check(Schema.isMaxProperties(20))
                    .annotate({ description: "The kind's settings, by name" }),
            ),
            target: Schema.optional(
                Schema.String.check(Schema.isMaxLength(2048)).annotate({
                    description:
                        "Shorthand for the one required setting: a webhook URL, an email address or an integration key",
                }),
            ),
            name: Schema.optional(
                Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)).annotate({
                    description: "Default: the kind",
                }),
            ),
            sendOnRecovery: Schema.optional(
                Schema.Boolean.annotate({
                    description:
                        "Tell this channel when a monitor is back up. Default true. Off leaves a PagerDuty or Opsgenie alert open",
                }),
            ),
            sign: Schema.optional(
                Schema.Boolean.annotate({
                    description:
                        "webhook: sign each request (standard-webhooks) and return the signing secret, once",
                }),
            ),
        }),
        execute: async ({ input, call }) => {
            const config = configOf(input.kind, input.config ?? input.target ?? {});
            const made = await writes.channel.create(call, {
                name: input.name ?? input.kind[0]!.toUpperCase() + input.kind.slice(1),
                kind: input.kind,
                config,
                ...(input.sendOnRecovery === undefined
                    ? {}
                    : { sendOnRecovery: input.sendOnRecovery }),
            });
            const signingSecret =
                input.sign && input.kind === "webhook"
                    ? await writes.channel.sign(call, made.id)
                    : undefined;
            return {
                ok: true,
                id: made.id,
                kind: input.kind,
                ...(signingSecret ? { signingSecret } : {}),
            };
        },
    });
    write({
        name: "delete_channel",
        description: "Delete a notification channel. Monitors that used it stop alerting there.",
        input: Schema.Struct({ id: id("A channel id from list_channels") }),
        annotations: destructive,
        execute: async ({ input, call }) => {
            await writes.channel.remove(call, input.id);
            return { ok: true, id: input.id };
        },
    });
    write({
        name: "test_channel",
        description:
            "Send a test notification through a channel and say whether it was delivered. Limited to 5 a minute.",
        input: Schema.Struct({ id: id("A channel id from list_channels") }),
        annotations: { ...writing, openWorldHint: true },
        execute: ({ input, call }) => writes.channel.test(call, input.id),
    });
    write({
        name: "create_status_page",
        description:
            "Publish a status page. Give monitorIds for one group, or groups to arrange several. The slug (the public address) is made from the title when you leave it out. The answer has the public URL.",
        input: Schema.Struct({
            title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
            slug: Schema.optional(
                Schema.String.check(Schema.isPattern(new RegExp(SLUG))).annotate({
                    description: "Lower case letters, digits and dashes. Unique on the server",
                }),
            ),
            description: Schema.optional(Schema.String.check(Schema.isMaxLength(1000))),
            monitorIds: Schema.optional(
                ids("Shortcut: show these monitors in one group called Services"),
            ),
            groups: GROUPS,
            ...PAGE_SETTINGS,
        }),
        execute: async ({ input, call }) => {
            const { monitorIds, groups, password, title, slug, description, ...settings } = input;
            return {
                ok: true,
                ...(await writes.pages.create(
                    call,
                    {
                        title,
                        slug,
                        description: description ?? "",
                        groups: groups ?? SERVICES_GROUP(monitorIds ?? []),
                        ...settings,
                    },
                    password,
                )),
            };
        },
    });
    write({
        name: "update_status_page",
        description:
            "Change a status page found by its slug. Send only what changes; groups replaces all groups.",
        input: Schema.Struct({
            slug: Schema.String.check(Schema.isMaxLength(63)).annotate({
                description: "The page's current slug",
            }),
            title: Schema.optional(
                Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
            ),
            newSlug: Schema.optional(
                Schema.String.check(Schema.isPattern(new RegExp(SLUG))).annotate({
                    description: "Moves the public address",
                }),
            ),
            description: Schema.optional(Schema.String.check(Schema.isMaxLength(1000))),
            monitorIds: Schema.optional(
                ids("Shortcut: replace the groups with one group called Services"),
            ),
            groups: GROUPS,
            ...PAGE_SETTINGS,
        }),
        annotations: { ...writing, idempotentHint: true },
        execute: async ({
            input: { slug, newSlug, monitorIds, groups, password, ...rest },
            call,
        }) => ({
            ok: true,
            ...(await writes.pages.update(
                call,
                slug,
                {
                    ...rest,
                    ...(newSlug ? { slug: newSlug } : {}),
                    ...(groups
                        ? { groups }
                        : monitorIds
                          ? { groups: SERVICES_GROUP(monitorIds) }
                          : {}),
                },
                password,
            )),
        }),
    });
    write({
        name: "set_monitor_badges",
        description:
            "Turn the public badges (SVG images of status, uptime and response time, for a README or a site) of a monitor on or off. Anyone with the addresses can see that monitor's figures, so they are off until asked for. rotate gives new addresses and ends the old ones.",
        input: Schema.Struct({
            id: id("A monitor id from list_monitors"),
            enabled: Schema.Boolean,
            rotate: Schema.optional(Schema.Boolean),
        }),
        annotations: { ...writing, idempotentHint: true },
        execute: async ({ input, call }) => {
            const { token } = await call("setMonitorBadges", input);
            return { ok: true, badges: token ? badgeUrls(baseURL, token) : null };
        },
    });
    write({
        name: "post_status_update",
        description:
            "Write a note on a status page about an incident or maintenance, shown to its readers. Post again with resolved true when it is over.",
        input: Schema.Struct({
            slug: Schema.String.check(Schema.isMaxLength(63)).annotate({
                description: "The page's slug",
            }),
            title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
            body: Schema.optional(Schema.String.check(Schema.isMaxLength(5000))),
            severity: Schema.optional(oneOf(["info", "minor", "major", "critical"])),
            resolved: Schema.optional(Schema.Boolean),
        }),
        execute: async ({ input, call }) => ({
            ok: true,
            ...(await writes.pages.post(call, input.slug, {
                title: input.title,
                body: input.body ?? "",
                severity: input.severity ?? "info",
                resolved: input.resolved ?? false,
            })),
        }),
    });
    write({
        name: "setup_monitoring",
        description:
            "The fastest way to start: give the addresses to watch and, if you want alerts, where. It adds the alert channel (or reuses one with the same kind and settings), creates a monitor for each address on it (or attaches the channel to the existing one), and can publish a status page over them. Returns ids and the public status page URL. Items fail on their own.",
        input: Schema.Struct({
            urls: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)))
                .check(Schema.isMinLength(1), Schema.isMaxLength(50))
                .annotate({
                    description:
                        "https://example.com, host:port, tcp://host:port, ping://host, ws://host/path or a bare host name",
                }),
            alert: Schema.optional(
                Schema.Struct(
                    Object.fromEntries(
                        CHANNEL_KINDS.map((kind) => [
                            kind,
                            Schema.optional(
                                Schema.Union([
                                    Schema.String.check(Schema.isMaxLength(2048)),
                                    Schema.Record(
                                        Schema.String,
                                        Schema.String.check(Schema.isMaxLength(4000)),
                                    ),
                                ]),
                            ),
                        ]),
                    ),
                ).annotate({
                    description: `Where to alert, by channel kind. A string is the kind's one required setting (a webhook URL, an email address, an integration key); an object is its settings: ${CHANNEL_HELP}`,
                }),
            ),
            statusPage: Schema.optional(
                Schema.Struct({
                    title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
                    slug: Schema.optional(Schema.String.check(Schema.isPattern(new RegExp(SLUG)))),
                }).annotate({ description: "Publish a status page showing all of them" }),
            ),
        }),
        perMinute: 10,
        execute: ({ input, call, orgId }) => writes.setup(call, orgId, input),
    });
    write({
        name: "import_config",
        description:
            "Move to Uptime Kit from Uptime Kuma, Gatus or Checkmate. Pass the file's text: Uptime Kuma's backup JSON (Settings > Backup), a Gatus config.yaml, or Checkmate's monitors export JSON. Monitors, notification channels and (where the file has them) maintenance windows are created; HTTP, TCP, ping, DNS, push and websocket monitors carry over, other kinds are listed as skipped. Monitors already there (same target) are kept. With dryRun true it only returns what would be created, skipped and warned about; ask the person before running it for real. Uptime Kuma's kuma.db (status pages and history) cannot be sent as text: use the Import page.",
        input: Schema.Struct({
            source: oneOf(SOURCES),
            content: Schema.String.check(
                Schema.isMinLength(1),
                Schema.isMaxLength(2_000_000),
            ).annotate({ description: "The backup JSON, config YAML or export JSON as text" }),
            dryRun: Schema.optional(
                Schema.Boolean.annotate({
                    description: "Only preview: create nothing. Default false",
                }),
            ),
        }),
        perMinute: 5,
        execute: async ({ input, call, orgId }) => {
            try {
                const plan = await importer.parse({ source: input.source, text: input.content });
                if (input.dryRun) return { dryRun: true, ...previewOf(plan) };
                return {
                    dryRun: false,
                    ...(await importer.apply(plan, { call, orgId })),
                };
            } catch (cause) {
                if (cause instanceof ImportError)
                    throw new ApiError(400, "bad_request", cause.message);
                throw cause;
            }
        },
    });
}
