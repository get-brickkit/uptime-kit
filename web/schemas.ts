import { Schema } from "effect";
import { MONITOR_TYPES } from "./shared/monitor-types";
import { Timing } from "./shared/timing";

const NullNumber = Schema.NullOr(Schema.Number);

export const User = Schema.Struct({
    id: Schema.String,
    email: Schema.String,
    name: Schema.String,
});
export type User = typeof User.Type;

export const Workspace = Schema.Struct({
    userId: Schema.String,
    org: Schema.Struct({ id: Schema.String, name: Schema.String }),
    role: Schema.String,
    orgs: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
    mail: Schema.Boolean,
});
export type Workspace = typeof Workspace.Type;

export const Instance = Schema.Struct({
    edition: Schema.String,
    signUpOpen: Schema.Boolean,
    setupNeeded: Schema.Boolean,
    appUrl: Schema.String,
    domainSlug: Schema.NullOr(Schema.String),
    passwordSignIn: Schema.Boolean,
    providers: Schema.Array(
        Schema.Struct({
            id: Schema.String,
            name: Schema.String,
            issuer: Schema.optional(Schema.String),
        }),
    ),
});
export type Instance = typeof Instance.Type;

export const Smtp = Schema.Struct({
    host: Schema.String,
    port: Schema.Number,
    secure: Schema.Boolean,
    user: Schema.String,
    hasPassword: Schema.Boolean,
    from: Schema.String,
    updatedAt: Schema.NullOr(Schema.Number),
});
export type Smtp = typeof Smtp.Type;

export const Passkey = Schema.Struct({
    id: Schema.String,
    name: Schema.NullOr(Schema.String),
    createdAt: Schema.String,
});
export type Passkey = typeof Passkey.Type;

export const ApiKey = Schema.Struct({
    id: Schema.String,
    name: Schema.NullOr(Schema.String),
    start: Schema.NullOr(Schema.String),
    createdAt: Schema.String,
    lastRequest: Schema.NullOr(Schema.String),
    expiresAt: Schema.NullOr(Schema.String),
    write: Schema.Boolean,
});
export type ApiKey = typeof ApiKey.Type;

export const TeamMember = Schema.Struct({
    id: Schema.String,
    userId: Schema.String,
    role: Schema.String,
    name: Schema.String,
    email: Schema.String,
});
export const PendingInvitation = Schema.Struct({
    id: Schema.String,
    email: Schema.String,
    role: Schema.String,
});
export const Team = Schema.Struct({
    members: Schema.Array(TeamMember),
    invitations: Schema.Array(PendingInvitation),
});
export type Team = typeof Team.Type;

export const InviteInfo = Schema.Struct({
    id: Schema.String,
    orgName: Schema.String,
    email: Schema.String,
    role: Schema.String,
});
export type InviteInfo = typeof InviteInfo.Type;

export const Heartbeat = Schema.Struct({
    ok: Schema.Boolean,
    latencyMs: Schema.Number,
    at: Schema.Number,
    maintenance: Schema.Boolean,
});

export const PageView = Schema.Struct({
    kind: Schema.String,
    name: Schema.String,
    url: Schema.String,
    problem: Schema.NullOr(Schema.String),
    degraded: Schema.NullOr(Schema.String),
    components: Schema.Array(
        Schema.Struct({
            id: Schema.String,
            name: Schema.String,
            group: Schema.String,
            status: Schema.String,
            down: Schema.Literals(["yes", "degraded", "no"]),
        }),
    ),
});
export type PageView = typeof PageView.Type;

export const MonitorView = Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    type: Schema.Literals(MONITOR_TYPES),
    target: Schema.String,
    host: Schema.String,
    port: Schema.Number,
    intervalSec: Schema.Number,
    timeoutMs: Schema.Number,
    acceptedStatus: Schema.String,
    method: Schema.String,
    headerNames: Schema.Array(Schema.String),
    body: Schema.String,
    ignoreTls: Schema.Boolean,
    followRedirects: Schema.Boolean,
    invert: Schema.Boolean,
    maxResponseMs: Schema.Number,
    jsonPath: Schema.String,
    jsonOp: Schema.String,
    jsonExpected: Schema.String,
    dnsType: Schema.String,
    dnsServer: Schema.String,
    pushToken: Schema.String,
    matchers: Schema.String,
    alertExpiryHours: Schema.Number,
    components: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
    degradedIsDown: Schema.Boolean,
    alertLastCallAt: NullNumber,
    badgeToken: Schema.String,
    retryIntervalSec: Schema.Number,
    resendMinutes: Schema.Number,
    description: Schema.String,
    tags: Schema.Array(Schema.Struct({ name: Schema.String, color: Schema.String })),
    group: Schema.String,
    keyword: Schema.String,
    keywordMode: Schema.String,
    certWarnDays: Schema.Number,
    channelIds: Schema.Array(Schema.String),
    locationIds: Schema.Array(Schema.String),
    locationRule: Schema.String,
    unchecked: Schema.Boolean,
    undecided: Schema.Boolean,
    broken: Schema.Array(
        Schema.Struct({ id: Schema.String, name: Schema.String, at: Schema.Number }),
    ),
    paused: Schema.Boolean,
    state: Schema.String,
    failures: Schema.Number,
    retries: Schema.Number,
    maintenance: Schema.Boolean,
    downSince: NullNumber,
    last: Schema.NullOr(
        Schema.Struct({
            ok: Schema.Boolean,
            status: NullNumber,
            latencyMs: Schema.Number,
            certDaysLeft: NullNumber,
            error: Schema.NullOr(Schema.String),
            at: Schema.Number,
        }),
    ),
    heartbeats: Schema.Array(Heartbeat),
    uptime24h: NullNumber,
    uptime30d: NullNumber,
    avgLatencyMs: NullNumber,
});
export type MonitorView = typeof MonitorView.Type;

const Day = Schema.Struct({ day: Schema.String, uptime: NullNumber });

const Series = Schema.Array(
    Schema.Struct({
        t: Schema.Number,
        latencyMs: NullNumber,
        down: Schema.Boolean,
        timing: Schema.NullOr(Timing),
    }),
);

export const Detail = Schema.Struct({
    series: Series,
    locations: Schema.Array(
        Schema.Struct({
            id: Schema.String,
            name: Schema.String,
            status: Schema.String,
            series: Series,
            timing: Schema.NullOr(Timing),
            avgTimingOf: Schema.NullOr(Schema.Literals(["successful", "failed"])),
            recent: Schema.Array(Heartbeat),
            last: Schema.NullOr(
                Schema.Struct({
                    ok: Schema.Boolean,
                    latencyMs: Schema.Number,
                    error: Schema.NullOr(Schema.String),
                    at: Schema.Number,
                }),
            ),
        }),
    ),
    timing: Schema.NullOr(Timing),
    avgTimingOf: Schema.NullOr(Schema.Literals(["successful", "failed"])),
    days: Schema.Array(Day),
    incidents: Schema.Array(
        Schema.Struct({
            id: Schema.String,
            startedAt: Schema.Number,
            resolvedAt: NullNumber,
            durationMs: NullNumber,
            reason: Schema.String,
            note: Schema.String,
        }),
    ),
});
export type Detail = typeof Detail.Type;

const Named = Schema.Struct({ id: Schema.String, name: Schema.String });
const LastFailure = Schema.Struct({
    at: Schema.Number,
    reason: Schema.String,
    monitor: Schema.NullOr(Named),
    location: Schema.NullOr(Named),
    partly: Schema.optionalKey(Schema.Boolean),
});

export const Location = Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    builtin: Schema.Boolean,
    status: Schema.String,
    lastSeenAt: NullNumber,
    channelId: Schema.NullOr(Schema.String),
    lastFailure: Schema.NullOr(LastFailure),
    monitors: Schema.Number,
});
export type Location = typeof Location.Type;

export const Channel = Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    kind: Schema.String,
    config: Schema.Record(Schema.String, Schema.String),
    sendOnRecovery: Schema.Boolean,
    lastFailure: Schema.NullOr(LastFailure),
});
export type Channel = typeof Channel.Type;

export const Group = Schema.Struct({
    name: Schema.String,
    monitorIds: Schema.Array(Schema.String),
});
export type Group = typeof Group.Type;

export const StatusPage = Schema.Struct({
    id: Schema.String,
    slug: Schema.String,
    title: Schema.String,
    description: Schema.String,
    groups: Schema.Array(Group),
    domain: Schema.NullOr(Schema.String),
    domainToken: Schema.NullOr(Schema.String),
    domainVerifiedAt: Schema.NullOr(Schema.Number),
    logoUrl: Schema.String,
    footer: Schema.String,
    customCss: Schema.String,
    theme: Schema.String,
    showCertExpiry: Schema.Boolean,
    noindex: Schema.Boolean,
    locked: Schema.Boolean,
    emailUpdates: Schema.String,
    design: Schema.String,
    brandColor: Schema.String,
    brandUp: Schema.Boolean,
    corners: Schema.String,
    width: Schema.String,
    history: Schema.String,
    headerUrl: Schema.String,
});
export type StatusPage = typeof StatusPage.Type;

export const Subscribers = Schema.Struct({
    confirmed: Schema.Number,
    pending: Schema.Number,
    /** Null for a member, who sees the count only. */
    items: Schema.NullOr(
        Schema.Array(
            Schema.Struct({
                id: Schema.String,
                email: Schema.String,
                createdAt: Schema.Number,
                confirmedAt: Schema.NullOr(Schema.Number),
            }),
        ),
    ),
});
export type Subscribers = typeof Subscribers.Type;

export const Post = Schema.Struct({
    id: Schema.String,
    pageId: Schema.String,
    title: Schema.String,
    body: Schema.String,
    severity: Schema.String,
    resolved: Schema.Boolean,
    createdAt: Schema.Number,
});
export type Post = typeof Post.Type;

export const Window = Schema.Struct({
    id: Schema.String,
    title: Schema.String,
    startsAt: Schema.Number,
    endsAt: Schema.Number,
    kind: Schema.String,
    startTime: Schema.String,
    durationMin: Schema.Number,
    timezone: Schema.String,
    weekdays: Schema.Array(Schema.Number),
    monthDays: Schema.Array(Schema.Number),
    activeFrom: Schema.NullOr(Schema.String),
    activeUntil: Schema.NullOr(Schema.String),
    active: Schema.Boolean,
    activatedAt: Schema.Number,
    monitorIds: Schema.Array(Schema.String),
});
export type Window = typeof Window.Type;

export const PublicPage = Schema.Struct({
    title: Schema.String,
    description: Schema.String,
    logoUrl: Schema.String,
    footer: Schema.String,
    customCss: Schema.String,
    theme: Schema.String,
    look: Schema.Struct({
        design: Schema.String,
        brandColor: Schema.String,
        brandUp: Schema.Boolean,
        corners: Schema.String,
        width: Schema.String,
        history: Schema.String,
        headerUrl: Schema.String,
    }),
    locked: Schema.Boolean,
    subscribe: Schema.Boolean,
    overall: Schema.String,
    groups: Schema.Array(
        Schema.Struct({
            name: Schema.String,
            monitors: Schema.Array(
                Schema.Struct({
                    name: Schema.String,
                    state: Schema.String,
                    uptime90d: NullNumber,
                    uptime30d: NullNumber,
                    certDaysLeft: NullNumber,
                    days: Schema.Array(Day),
                }),
            ),
        }),
    ),
    incidents: Schema.Array(Schema.Struct({ monitor: Schema.String, since: Schema.Number })),
    maintenance: Schema.Array(
        Schema.Struct({
            title: Schema.String,
            startsAt: Schema.Number,
            endsAt: Schema.NullOr(Schema.Number),
        }),
    ),
    posts: Schema.Array(
        Schema.Struct({
            title: Schema.String,
            body: Schema.String,
            severity: Schema.String,
            resolved: Schema.Boolean,
            createdAt: Schema.Number,
        }),
    ),
});
export type PublicPage = typeof PublicPage.Type;

export const ImportPreview = Schema.Struct({
    token: Schema.String,
    source: Schema.String,
    counts: Schema.Struct({
        monitors: Schema.Number,
        channels: Schema.Number,
        pages: Schema.Number,
        windows: Schema.Number,
        historyDays: Schema.Number,
    }),
    monitors: Schema.Array(
        Schema.Struct({
            name: Schema.String,
            type: Schema.String,
            target: Schema.String,
            group: Schema.String,
        }),
    ),
    channels: Schema.Array(Schema.Struct({ name: Schema.String, kind: Schema.String })),
    pages: Schema.Array(
        Schema.Struct({ title: Schema.String, groups: Schema.Number, domain: Schema.String }),
    ),
    windows: Schema.Array(Schema.Struct({ title: Schema.String, kind: Schema.String })),
    warnings: Schema.Array(Schema.String),
    skipped: Schema.Array(
        Schema.Struct({ kind: Schema.String, name: Schema.String, reason: Schema.String }),
    ),
});
export type ImportPreview = typeof ImportPreview.Type;

export const ImportReport = Schema.Struct({
    created: Schema.Struct({
        monitors: Schema.Number,
        channels: Schema.Number,
        pages: Schema.Number,
        windows: Schema.Number,
    }),
    skipped: Schema.Array(
        Schema.Struct({ kind: Schema.String, name: Schema.String, reason: Schema.String }),
    ),
    errors: Schema.Array(
        Schema.Struct({ kind: Schema.String, name: Schema.String, error: Schema.String }),
    ),
    warnings: Schema.Array(Schema.String),
    pushUrls: Schema.Array(Schema.Struct({ name: Schema.String, url: Schema.String })),
    domains: Schema.Array(
        Schema.Struct({
            page: Schema.String,
            domain: Schema.String,
            record: Schema.String,
            value: Schema.String,
        }),
    ),
});
export type ImportReport = typeof ImportReport.Type;

export const LinkedAccount = Schema.Struct({
    id: Schema.String,
    providerId: Schema.String,
    accountId: Schema.String,
});
export type LinkedAccount = typeof LinkedAccount.Type;
