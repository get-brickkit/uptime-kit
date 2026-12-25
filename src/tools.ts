import * as Brick from "@brickkit/core";
import { Effect, Schema } from "effect";
import { ApiError, type ReadApi } from "./api";
import { MCP_WRITE_SCOPE } from "./auth";
import { CHANNEL_SPECS } from "../web/shared/channel-kinds";
import { LOCATION_RULES } from "../web/shared/locations";
import { MIN_INTERVAL_SEC } from "../web/shared/logic";
import { MAX_FOLLOWED } from "../web/shared/status-page";
import { MAX_CSS_BYTES, MAX_FOOTER } from "./pages";
import { CORNERS, DESIGNS, DESIGN_IDS, HISTORY, WIDTHS } from "../web/shared/designs";
import { BrandColor, ImageUrl, oneOf } from "./services/uptime/shared";
import {
    CHANNEL_KINDS,
    DNS_TYPES,
    EMAIL_UPDATES,
    HTTP_METHODS,
    JSON_OPS,
    PAGE_THEMES,
} from "./schema";
import type { Importer as ImportApi } from "./import";
import type { Call, WriteApi } from "./writes";
import { Actor } from "./services/uptime/actor";
import { callAs } from "./services/uptime/call";
import { Importer, Reads, Settings, Writes } from "./services/uptime/context";

export { oneOf };

export const SLUG = "^[a-z0-9][a-z0-9-]{0,62}$";
export const id = (what: string) =>
    Schema.String.check(Schema.isMaxLength(100)).annotate({ description: what });
export const ids = (description: string) =>
    Schema.Array(Schema.String.check(Schema.isMaxLength(100)))
        .check(Schema.isMaxLength(100))
        .annotate({ description });

export const CHANNEL_HELP = CHANNEL_KINDS.map(
    (kind) =>
        `${kind} (${CHANNEL_SPECS[kind].fields
            .map((f) => f.name + (f.required || f.fallback ? "" : "?"))
            .join(", ")}${CHANNEL_SPECS[kind].note ? `; ${CHANNEL_SPECS[kind].note}` : ""})`,
).join("; ");

export const MONITOR_FIELDS = {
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
    matchers: Schema.optional(
        Schema.String.check(Schema.isMaxLength(1000)).annotate({
            description:
                'alertmanager: which alerts count, such as severity=critical, service=~"api|web". Empty counts all',
        }),
    ),
    alertExpiryHours: Schema.optional(
        Schema.Int.check(
            Schema.isGreaterThanOrEqualTo(1),
            Schema.isLessThanOrEqualTo(720),
        ).annotate({
            description:
                "alertmanager: drop a firing alert that is not repeated for this many hours. Default 24; keep it above repeat_interval",
        }),
    ),
    components: Schema.optional(
        Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(250)))
            .check(Schema.isMaxLength(MAX_FOLLOWED))
            .annotate({
                description:
                    "statuspage: follow only these components, by name (Group/Name when two share a name) or id, from read_status_page. Empty follows the whole page",
            }),
    ),
    degradedIsDown: Schema.optional(
        Schema.Boolean.annotate({
            description:
                "statuspage: also down when the provider says degraded performance. Default false",
        }),
    ),
    channelIds: Schema.optional(
        ids("Channels (from list_channels) to alert when it goes down or up"),
    ),
    locationIds: Schema.optional(
        ids(
            "Where to check it from (ids from list_locations; `server` is the server itself). Empty: the server alone. Not for push, alertmanager or statuspage monitors",
        ),
    ),
    locationRule: Schema.optional(
        oneOf(LOCATION_RULES).annotate({
            description:
                "With two or more locations, down when any, most (more than half, the default) or all of them fail",
        }),
    ),
};
export const GROUPS = Schema.optional(
    Schema.Array(
        Schema.Struct({
            name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
            monitorIds: ids(""),
        }),
    )
        .check(Schema.isMaxLength(50))
        .annotate({ description: "Groups of monitors, each with a name, shown in this order" }),
);
export const PAGE_SETTINGS = {
    logoUrl: Schema.optional(
        ImageUrl.annotate({
            description: "An https address of a logo for the header. Empty for none",
        }),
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
    theme: Schema.optional(
        oneOf(PAGE_THEMES).annotate({
            description: "Light, dark, or auto to follow the visitor's system",
        }),
    ),
    design: Schema.optional(
        oneOf(DESIGN_IDS).annotate({
            description: `The page's theme, its whole layout. ${DESIGN_IDS.map((id) => `${id}: ${DESIGNS[id].about}`).join(" ")}`,
        }),
    ),
    brandColor: Schema.optional(
        BrandColor.annotate({
            description:
                "The brand colour as six hex digits, such as #7c3aed. An empty string removes it. Text on it is chosen for you",
        }),
    ),
    brandUp: Schema.optional(
        Schema.Boolean.annotate({
            description:
                "Show Operational in the brand colour instead of green. Ignored where the colour looks like a warning",
        }),
    ),
    corners: Schema.optional(oneOf(CORNERS)),
    width: Schema.optional(oneOf(WIDTHS)),
    history: Schema.optional(
        oneOf(HISTORY).annotate({ description: "Show or hide the daily history" }),
    ),
    headerUrl: Schema.optional(
        ImageUrl.annotate({
            description: `An https address of a header image, used by these themes: ${DESIGN_IDS.filter((id) => DESIGNS[id].image).join(", ")}. Empty for none`,
        }),
    ),
    showCertExpiry: Schema.optional(
        Schema.Boolean.annotate({
            description: "Show the days left on certificates of cert monitors",
        }),
    ),
    noindex: Schema.optional(
        Schema.Boolean.annotate({ description: "Ask search engines not to list the page" }),
    ),
    emailUpdates: Schema.optional(
        oneOf(EMAIL_UPDATES).annotate({
            description:
                "Let visitors subscribe by email: posts (status updates only) or all (also outages of the page's monitors). off is the default. Needs a mail server",
        }),
    ),
    password: Schema.optional(
        Schema.String.check(Schema.isMaxLength(200)).annotate({
            description:
                "Ask visitors for this password (6 or more characters; write-only, never shown again). On update, an empty string removes it. A page with a password has no feed",
        }),
    ),
};
export const SERVICES_GROUP = (monitorIds: string[]) => [{ name: "Services", monitorIds }];

export const writing = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
export const destructive = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

const reading = { readOnlyHint: true, openWorldHint: false };

const READ_ONLY = `This connection is read-only. Use an API key with read and write access, or sign in again and allow the ${MCP_WRITE_SCOPE} scope`;

const guard = (work: () => Promise<unknown>) =>
    Effect.tryPromise({
        try: work,
        catch: (cause) =>
            cause instanceof ApiError
                ? new Brick.BrickError({
                      code: cause.code.toUpperCase(),
                      status: cause.status,
                      message: cause.message,
                  })
                : cause,
    }).pipe(Effect.orDie);

export const read = (config: {
    name: string;
    description: string;
    input?: any;
    execute: (args: {
        input: any;
        orgId: string;
        call: Call;
        api: ReadApi;
        writes: WriteApi;
    }) => Promise<unknown>;
}) =>
    ({
        name: config.name,
        description: config.description,
        annotations: reading,
        input: config.input ?? Schema.Struct({}),
        execute: function* ({ input }: any) {
            const caller = yield* Actor;
            const call = yield* callAs("mcp", caller);
            const api = yield* Reads;
            const writes = yield* Writes;
            return yield* guard(() =>
                config.execute({ input, orgId: caller.org.id, call, api, writes }),
            );
        },
    }) as any;

export const write = (config: {
    name: string;
    description: string;
    input: any;
    annotations?: Record<string, boolean>;
    perMinute?: number;
    execute: (args: {
        input: any;
        call: Call;
        orgId: string;
        writes: WriteApi;
        importer: ImportApi;
        baseURL: string;
    }) => Promise<unknown>;
}) =>
    ({
        name: config.name,
        description: config.description,
        annotations: config.annotations ?? writing,
        input: config.input,
        rateLimit: { per: "actor", max: config.perMinute ?? 60, windowMs: 60_000 },
        execute: function* ({ input }: any) {
            const caller = yield* Actor;
            if (!caller.user.write)
                throw new Brick.BrickError({
                    code: "READ_ONLY",
                    status: 403,
                    message: READ_ONLY,
                });
            const call = yield* callAs("mcp", caller);
            const writes = yield* Writes;
            const importer = yield* Importer;
            const { baseURL } = yield* Settings;
            return yield* guard(() =>
                config.execute({ input, call, orgId: caller.org.id, writes, importer, baseURL }),
            );
        },
    }) as any;
