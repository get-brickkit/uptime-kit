import { Schema } from "effect";
import { defineMessageUnion } from "foldkit/message";
import { UrlRequest } from "foldkit/navigation";
import { Url } from "foldkit/url";
import { AppRoute } from "./route";
import {
    ApiKey,
    Channel,
    Detail,
    ImportPreview,
    ImportReport,
    MonitorView,
    Passkey,
    Post,
    PublicPage,
    InviteInfo,
    Instance,
    Smtp,
    StatusPage,
    Team,
    User,
    Window,
    Workspace,
} from "./schemas";

// MODEL

/** Whether the visitor's session has been looked up yet, and what it found. */
export const SESSION = {
    Loading: "loading",
    SignedOut: "signedOut",
    SignedIn: "signedIn",
} as const;

export const Model = Schema.Struct({
    route: AppRoute,
    /** The time of the last tick, for "5 min ago". */
    now: Schema.Number,
    session: Schema.String,
    user: Schema.NullOr(User),
    /** The organization the account works in, and the role it has there. */
    workspace: Schema.NullOr(Workspace),
    /** Its members and pending invitations, loaded on the Team screen. */
    team: Schema.NullOr(Team),
    /** The invitation open on /invite/:id. */
    invite: Schema.NullOr(InviteInfo),
    /** The server's edition, loaded at start. Null until it answers. */
    instance: Schema.NullOr(Instance),
    /** The mail server settings, loaded on the Mail tab of a self-hosted server. */
    smtp: Schema.NullOr(Smtp),
    /** The passkeys of the account, loaded on the Security tab. */
    passkeys: Schema.NullOr(Schema.Array(Passkey)),
    /** The API keys of the organization, loaded on the API keys tab for owners and admins. */
    apiKeys: Schema.NullOr(Schema.Array(ApiKey)),
    /** A key just made, with its secret: shown once, and gone when dismissed or the person leaves the page. */
    newKey: Schema.NullOr(Schema.Struct({ name: Schema.String, secret: Schema.String })),
    /** The key whose revoke button was pressed, waiting for a second press to confirm. */
    revoking: Schema.NullOr(Schema.String),
    /** The create dialog open over the page: monitor, channel, page, window, key or invite. */
    creating: Schema.NullOr(Schema.String),
    /** The delete waiting for a second press in a dialog: what kind of record, which one, and its name. */
    confirm: Schema.NullOr(
        Schema.Struct({ kind: Schema.String, id: Schema.String, name: Schema.String }),
    ),
    /** The name an MCP client gave itself, on the consent screen. */
    oauthClient: Schema.NullOr(Schema.String),
    /** Where to go once signed in: the invitation a signed-out visitor came for. */
    returnTo: Schema.NullOr(Schema.String),

    /** The sidebar is folded to its icon rail. Kept in localStorage. */
    collapsed: Schema.Boolean,
    /** The sidebar drawer is open on a narrow screen. */
    navOpen: Schema.Boolean,

    /** Every text input of every form, by key such as `signin.email` or `monitor.new.url`. */
    fields: Schema.Record(Schema.String, Schema.String),
    /** Every group of checkboxes, by key, holding the chosen values. */
    picks: Schema.Record(Schema.String, Schema.Array(Schema.String)),
    /** What is in flight, by key such as `signin`, `check:<id>` or `test:<id>`. Each request clears only its own key. */
    busy: Schema.Array(Schema.String),
    /** The last success of each scope, as a sentence, such as `form:profile`: "Name saved." */
    done: Schema.Record(Schema.String, Schema.String),
    /** The last failure of each scope, by key such as `overview`, `check:<id>` or `form:monitor`. */
    errors: Schema.Record(Schema.String, Schema.String),

    monitors: Schema.Array(MonitorView),
    /** Whether the monitors have loaded at least once, so an empty list is not mistaken for a failed one. */
    monitorsLoaded: Schema.Boolean,
    detail: Schema.NullOr(Schema.Struct({ id: Schema.String, data: Detail })),
    /** What the uploaded file would create, waiting for the person to agree; and what the import did. */
    importPreview: Schema.NullOr(ImportPreview),
    importReport: Schema.NullOr(ImportReport),
    /** The monitor whose settings form is open. */
    editing: Schema.NullOr(Schema.String),
    /** The page whose posts and groups are open. */

    channels: Schema.Array(Channel),
    pages: Schema.Array(StatusPage),
    posts: Schema.Array(Post),
    windows: Schema.Array(Window),
    adminLoaded: Schema.Boolean,
    /** The result of the last test notification, by channel id: "ok" or the reason. */
    tests: Schema.Record(Schema.String, Schema.String),

    /** loading, ready, notFound or failed. */
    publicState: Schema.String,
    publicPage: Schema.NullOr(PublicPage),

    /** The landing page's example outage: none yet, the first monitor down, or back up. */
    demo: Schema.Literals(["idle", "down", "recovered"]),
    /** A one-line confirmation on the account pages: a passkey added, a reset link sent, a password changed. */
    notice: Schema.NullOr(Schema.String),
});
export type Model = typeof Model.Type;

// MESSAGE

export const Message = defineMessageUnion({
    ChangedUrl: { url: Url },
    ClickedLink: { request: UrlRequest },
    CompletedNavigate: {},
    /** The dithered background is running. It changes nothing: Mount needs a Message to report. */
    CompletedMountBackdrop: {},
    /** The landing page's "Simulate an outage" / "Bring it back" button. */
    ClickedDemo: {},
    Ticked: { now: Schema.Number },

    LoadedSession: { user: Schema.NullOr(User) },
    SucceededAuth: { user: User },
    LoadedWorkspace: { workspace: Workspace },
    LoadedTeam: { team: Team },
    LoadedInvite: { invite: InviteInfo },
    ToggledSidebar: {},
    /** The sidebar's folded state reached localStorage. It changes nothing: a Command needs a Message to report. */
    SavedSidebar: {},
    SetNav: { open: Schema.Boolean },
    LoadedInstance: { instance: Instance },
    LoadedSmtp: { smtp: Smtp },
    SubmittedSmtp: {},
    ClickedTestSmtp: {},
    SubmittedDomain: { pageId: Schema.String },
    ClickedVerifyDomain: { pageId: Schema.String },
    VerifiedDomain: {
        pageId: Schema.String,
        verified: Schema.Boolean,
        error: Schema.NullOr(Schema.String),
    },
    LoadedPasskeys: { passkeys: Schema.Array(Passkey) },
    LoadedApiKeys: { apiKeys: Schema.Array(ApiKey) },
    SubmittedApiKey: {},
    CreatedApiKey: { name: Schema.String, secret: Schema.String },
    DismissedNewKey: {},
    ClickedRevokeKey: { id: Schema.String },
    ClickedConfirmRevoke: { id: Schema.String },
    ClickedCancelRevoke: {},
    ClickedOpenCreate: { kind: Schema.String },
    ClickedAddChannel: { kind: Schema.String },
    ClickedCloseCreate: {},
    ClickedAskDelete: { kind: Schema.String, id: Schema.String, name: Schema.String },
    ConfirmedDelete: {},
    ClickedCancelConfirm: {},
    /** A snippet was put on the clipboard; `id` names which, so its button can say so. */
    ClickedCopy: { id: Schema.String, text: Schema.String },
    CompletedCopy: { id: Schema.String },
    LoadedOAuthClient: { name: Schema.String },
    ClickedConsent: { accept: Schema.Boolean },
    /** Better Auth ended a sign-in or consent step with a redirect: back to the MCP client's flow. */
    CompletedOAuthStep: { href: Schema.String },
    ClickedSignOut: {},
    CompletedSignOut: {},

    UpdatedField: { key: Schema.String, value: Schema.String },
    ToggledPick: { key: Schema.String, value: Schema.String },
    SubmittedSignIn: {},
    SubmittedSignUp: {},
    ClickedPasskeySignIn: {},
    ClickedAddPasskey: {},
    CompletedAddPasskey: {},
    SubmittedForgotPassword: {},
    SentPasswordReset: {},
    SubmittedResetPassword: {},
    CompletedPasswordReset: {},

    LoadedMonitors: { monitors: Schema.Array(MonitorView) },
    LoadedDetail: { id: Schema.String, detail: Detail },
    LoadedAdmin: {
        channels: Schema.Array(Channel),
        pages: Schema.Array(StatusPage),
        posts: Schema.Array(Post),
        windows: Schema.Array(Window),
    },
    /** A request failed. `scope` says which, so only that one is marked. */
    FailedRequest: {
        scope: Schema.String,
        error: Schema.String,
        unauthorized: Schema.Boolean,
    },

    ClickedCheck: { id: Schema.String },
    SucceededCheck: { id: Schema.String },
    ClickedTestChannel: { id: Schema.String },
    ClickedSignChannel: { id: Schema.String, name: Schema.String },
    CreatedChannelSecret: { name: Schema.String, secret: Schema.String },
    ClickedToggleWindow: { id: Schema.String, active: Schema.Boolean },
    SucceededTestChannel: {
        id: Schema.String,
        ok: Schema.Boolean,
        error: Schema.NullOr(Schema.String),
    },

    ClickedEditMonitor: { id: Schema.String },
    ClickedCancelEdit: {},
    SubmittedNewMonitor: {},
    SubmittedSettings: { id: Schema.String },
    ClickedPause: { id: Schema.String, paused: Schema.Boolean },
    ClickedDelete: { kind: Schema.String, id: Schema.String },
    SubmittedChannel: {},
    SubmittedPage: {},
    ClickedOpenPage: { id: Schema.String },
    SubmittedGroup: { pageId: Schema.String },
    SubmittedPageSettings: { pageId: Schema.String },
    /** Set a page's password from its field, or remove it. */
    SubmittedPagePassword: { pageId: Schema.String, clear: Schema.Boolean },
    ClickedBadges: { id: Schema.String, enabled: Schema.Boolean, rotate: Schema.Boolean },
    /** A visitor typed the password of a locked status page. */
    SubmittedUnlock: { slug: Schema.String },
    UnlockedPage: { slug: Schema.String },
    ClickedRemoveGroup: { pageId: Schema.String, index: Schema.Number },
    SubmittedPost: { pageId: Schema.String },
    ClickedResolvePost: { id: Schema.String, resolved: Schema.Boolean },
    SubmittedWindow: {},
    /** The import form: read the file and say what it holds. */
    SubmittedImportPreview: {},
    LoadedImportPreview: { preview: ImportPreview },
    ClickedImportApply: {},
    LoadedImportReport: { report: ImportReport },
    ClickedImportSource: { source: Schema.String },
    ClickedImportAgain: {},
    SubmittedInvite: {},
    SubmittedProfile: {},
    SubmittedPassword: {},
    ClickedDeletePasskey: { id: Schema.String },
    ClickedRevokeOthers: {},
    ChangedMemberRole: { memberId: Schema.String, role: Schema.String },
    ClickedRemoveMember: { memberId: Schema.String },
    ClickedCancelInvitation: { id: Schema.String },
    ClickedAcceptInvite: { id: Schema.String },
    ClickedDeclineInvite: { id: Schema.String },
    ChangedOrg: { id: Schema.String },
    SucceededMutation: { op: Schema.String, scope: Schema.String },

    LoadedPublic: { page: PublicPage },
    FailedPublic: { notFound: Schema.Boolean },
});
export type Message = typeof Message.Type;
