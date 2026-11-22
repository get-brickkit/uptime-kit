import { Schema } from "effect";

/** The shapes the server sends, as Schemas, so they can sit in the Model. Each mirrors an output schema in `src/queries.ts` or a CRUD resource in `src/create-app.ts`. */
const NullNumber = Schema.NullOr(Schema.Number);

export const User = Schema.Struct({
    id: Schema.String,
    email: Schema.String,
    name: Schema.String,
});
export type User = typeof User.Type;

/** The organization the caller works in, their role in it (owner, admin or member), and the others they belong to. */
export const Workspace = Schema.Struct({
    userId: Schema.String,
    org: Schema.Struct({ id: Schema.String, name: Schema.String }),
    role: Schema.String,
    orgs: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
});
export type Workspace = typeof Workspace.Type;

/** Which edition this server is: a self-hosted one opens on sign-in and takes new accounts by invitation only. */
export const Instance = Schema.Struct({
    edition: Schema.String,
    signUpOpen: Schema.Boolean,
    /** Where the app lives, for links out of a status page on a custom domain. */
    appUrl: Schema.String,
    /** The status page this host serves, when the visitor came in on a custom domain. */
    domainSlug: Schema.NullOr(Schema.String),
});
export type Instance = typeof Instance.Type;

/** A self-hosted server's mail settings. The password never comes back, only whether one is stored. */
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

/** A passkey of the account, as Better Auth lists it. */
export const Passkey = Schema.Struct({
    id: Schema.String,
    name: Schema.NullOr(Schema.String),
    createdAt: Schema.String,
});
export type Passkey = typeof Passkey.Type;

/** An API key of the organization, as Better Auth lists it. The secret is never part of it. */
export const ApiKey = Schema.Struct({
    id: Schema.String,
    name: Schema.NullOr(Schema.String),
    /** The first characters of the key, `uk_` included: enough to tell keys apart. */
    start: Schema.NullOr(Schema.String),
    createdAt: Schema.String,
    lastRequest: Schema.NullOr(Schema.String),
    expiresAt: Schema.NullOr(Schema.String),
    /** Whether the key may also change things, not only read. */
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

/** An invitation as its recipient sees it. */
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

export const MonitorView = Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    type: Schema.String,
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
    /** Set while badges are on for the monitor. */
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

export const Detail = Schema.Struct({
    series: Schema.Array(
        Schema.Struct({ t: Schema.Number, latencyMs: NullNumber, down: Schema.Boolean }),
    ),
    days: Schema.Array(Day),
    incidents: Schema.Array(
        Schema.Struct({
            id: Schema.String,
            startedAt: Schema.Number,
            resolvedAt: NullNumber,
            durationMs: NullNumber,
            reason: Schema.String,
        }),
    ),
});
export type Detail = typeof Detail.Type;

export const Channel = Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    kind: Schema.String,
    /** Secret settings arrive masked: a host, or the end of a token. */
    config: Schema.Record(Schema.String, Schema.String),
    sendOnRecovery: Schema.Boolean,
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
    /** Whether a password is set. The password itself never comes back. */
    locked: Schema.Boolean,
});
export type StatusPage = typeof StatusPage.Type;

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
    /** The page asks for its password: nothing else is filled in. */
    locked: Schema.Boolean,
    overall: Schema.String,
    groups: Schema.Array(
        Schema.Struct({
            name: Schema.String,
            monitors: Schema.Array(
                Schema.Struct({
                    name: Schema.String,
                    state: Schema.String,
                    uptime90d: NullNumber,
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

/** What an import would create, from `importPreview`: names and counts, never a secret. */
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

/** What `importApply` did. */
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
