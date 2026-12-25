import { Option } from "effect";
import type { Update } from "foldkit";
import { Message, SESSION, type Model } from "./model";
import {
    AddPasskey,
    AnswerConsent,
    ApplyImport,
    CheckMonitor,
    CheckSetupLink,
    LinkProvider,
    LoadAccounts,
    SignInWithProvider,
    CopyText,
    CreateApiKey,
    CreateFirstAccount,
    LoadAdmin,
    LoadApiKeys,
    LoadDetail,
    LoadHref,
    LoadInvite,
    LoadSmtp,
    LoadMonitors,
    LoadOAuthClient,
    LoadPasskeys,
    LoadPublic,
    LoadTeam,
    LoadWorkspace,
    Navigate,
    PreviewImport,
    Replace,
    SaveSidebar,
    RequestPasswordReset,
    ResetPassword,
    RunMutation,
    SignIn,
    SignInWithPasskey,
    SignOut,
    SignUp,
    SignChannel,
    TestChannel,
    TestSmtp,
    UnlockPage,
    VerifyDomain,
} from "./commands";
import {
    apiKeyPayload,
    channelPayload,
    invitePayload,
    monitorPayload,
    pagePayload,
    pageSettingsPayload,
    passwordPayload,
    postPayload,
    profilePayload,
    settingsFields,
    setupPayload,
    signInPayload,
    signUpPayload,
    smtpPayload,
    windowPayload,
    type Built,
} from "./forms";
import { AppRoute, needsAccount, settingsTab, urlToRoute } from "./route";
import { ssoError } from "./view/sso";

type Result = Update.Return<Model, Message>;
const isAuthRoute = (route: AppRoute) =>
    route._tag === "SignIn" || route._tag === "SignUp" || route._tag === "Setup";
const same = <T>(a: readonly T[], x: T) => a.filter((y) => y !== x);

const withError = (m: Model, scope: string, error: string | null): Model["errors"] => {
    const { [scope]: _dropped, ...rest } = m.errors;
    return error === null ? rest : { ...rest, [scope]: error };
};

const withoutKey = (record: Readonly<Record<string, string>>, key: string) => {
    const { [key]: _dropped, ...rest } = record;
    return rest;
};

const clearPrefix = <T>(record: Readonly<Record<string, T>>, ...prefixes: string[]) =>
    Object.fromEntries(
        Object.entries(record).filter(([key]) => !prefixes.some((p) => key.startsWith(p))),
    );

/** Linking a provider can fail onto /signin with a reason. The profile page is where that person reads it. */
const signedInHome = () => {
    const search = typeof location === "undefined" ? "" : location.search;
    return ssoError(search) === null ? "/" : `/settings/profile${search}`;
};

/** What a settings tab shows that belongs to the person, not the team. */
const tabCommands = (route: AppRoute) => {
    if (route._tag !== "Settings") return [];
    const tab = settingsTab(route);
    return [
        ...(tab === "security" ? [LoadPasskeys()] : []),
        ...(tab === "security" || tab === "profile" ? [LoadAccounts()] : []),
    ];
};

const reload = (model: Model) => [
    LoadWorkspace(),
    LoadMonitors(),
    LoadAdmin(),
    ...(model.route._tag === "Monitor" ? [LoadDetail({ id: model.route.id })] : []),
    ...(model.route._tag === "Invite" ? [LoadInvite({ id: model.route.id })] : []),
    ...(model.route._tag === "OAuthConsent" ? [LoadOAuthClient()] : []),
    ...tabCommands(model.route),
];

const enter = (model: Model, route: AppRoute) => {
    if (route._tag === "Status") return [LoadPublic({ slug: route.slug })];
    if (route._tag === "Setup")
        return model.instance?.setupNeeded === false
            ? [Replace({ href: "/signin" })]
            : [CheckSetupLink()];
    if (model.session !== SESSION.SignedIn) return [];
    if (route._tag === "Team") return [Replace({ href: "/settings/team" })];
    if (route._tag === "Settings") return [LoadWorkspace(), ...tabCommands(route)];
    if (route._tag === "Invite") return [LoadInvite({ id: route.id })];
    if (route._tag === "OAuthConsent") return [LoadOAuthClient()];
    return route._tag === "Monitor" ? [LoadDetail({ id: route.id })] : [];
};

const submit = <T>(model: Model, scope: string, op: string, built: Built<T>): Result =>
    built.ok
        ? {
              model: {
                  ...model,
                  busy: [...model.busy, scope],
                  errors: withError(model, scope, null),
              },
              commands: [RunMutation({ op, scope, payload: built.value })],
          }
        : { model: { ...model, errors: withError(model, scope, built.error) } };

const mutate = (model: Model, scope: string, op: string, payload: unknown): Result => ({
    model: { ...model, busy: [...model.busy, scope], errors: withError(model, scope, null) },
    commands: [RunMutation({ op, scope, payload })],
});

const noOrg = {
    workspace: null,
    team: null,
    apiKeys: null,
    newKey: null,
    revoking: null,
    creating: null,
    confirm: null,
    passkeys: null,
    accounts: null,
    smtp: null,
    invite: null,
    monitors: [],
    monitorsLoaded: false,
    detail: null,
    editing: null,
    importPreview: null,
    importReport: null,
    channels: [],
    pages: [],
    posts: [],
    windows: [],
    adminLoaded: false,
};

const signedOut = (model: Model): Model => ({
    ...model,
    session: SESSION.SignedOut,
    user: null,
    ...noOrg,
    tests: {},
    busy: [],
    // About the server, not the person: the sign-in page waits for the server unless this says it did not answer.
    errors: model.errors.instance === undefined ? {} : { instance: model.errors.instance },
    claimed: false,
});

const FORM_PREFIX: Record<string, string[]> = {
    createMonitor: ["monitor.new."],
    updateMonitor: ["set."],
    createChannel: ["channel."],
    createPage: ["page."],
    updatePage: ["group.", "pageset."],
    setPagePassword: ["pagepw."],
    createPost: ["post."],
    createWindow: ["win."],
    inviteMember: ["team."],
    changePassword: ["pw."],
    saveSmtp: ["smtp."],
    setPageDomain: ["domain."],
};

const CREATE: Record<string, { scope: string; op: string }> = {
    monitor: { scope: "form:monitor", op: "createMonitor" },
    channel: { scope: "form:channel", op: "createChannel" },
    page: { scope: "form:page", op: "createPage" },
    window: { scope: "form:window", op: "createWindow" },
    key: { scope: "form:apikey", op: "createKey" },
    invite: { scope: "form:team", op: "inviteMember" },
    group: { scope: "form:group", op: "updatePage" },
    post: { scope: "form:post", op: "createPost" },
};

const confirmed = (c: { kind: string; id: string }): Message => {
    switch (c.kind) {
        case "signout":
            return Message.ClickedSignOut();
        case "key":
            return Message.ClickedConfirmRevoke({ id: c.id });
        case "passkey":
            return Message.ClickedDeletePasskey({ id: c.id });
        case "account":
            return Message.ClickedUnlink({ id: c.id });
        case "member":
            return Message.ClickedRemoveMember({ memberId: c.id });
        case "invitation":
            return Message.ClickedCancelInvitation({ id: c.id });
        case "group": {
            const [pageId = "", index = "0"] = c.id.split(":");
            return Message.ClickedRemoveGroup({ pageId, index: Number(index) });
        }
        default:
            return Message.ClickedDelete({ kind: c.kind, id: c.id });
    }
};

const SWITCHES = ["acceptInvite", "switchOrg"];

const DONE: Record<string, string> = {
    updateProfile: "Name saved.",
    changePassword: "Password changed. Other devices are signed out.",
    revokeOthers: "Signed out of your other sessions.",
    saveSmtp: "Mail settings saved.",
    updatePage: "Saved.",
};

const SERVER_PATH = /^\/(api|badge|mcp|\.well-known)(\/|$)|^\/status\/[^/]+\/rss$/;

export const update = (model: Model, message: Message): Result =>
    Message.match<Result>(message, {
        ChangedUrl: ({ url }) => {
            const route = urlToRoute(url);
            const next: Model = {
                ...model,
                route,
                returnTo:
                    route._tag === "Invite" && model.session !== SESSION.SignedIn
                        ? `/invite/${route.id}`
                        : model.returnTo,
                navOpen: false,
                setupLink: route._tag === "Setup" ? ("checking" as const) : ("none" as const),
                editing: null,
                newKey:
                    (route._tag === "Settings" && settingsTab(route) === "api-keys") ||
                    route._tag === "Notifications"
                        ? model.newKey
                        : null,
                revoking: null,
                creating: null,
                confirm: null,
                publicState: route._tag === "Status" ? "loading" : model.publicState,
                publicPage: route._tag === "Status" ? null : model.publicPage,
            };
            const redirect = model.session === SESSION.SignedIn && isAuthRoute(route);
            return {
                model: next,
                commands: redirect ? [Navigate({ href: "/" })] : enter(next, route),
            };
        },
        ClickedLink: ({ request }) => {
            if (request._tag === "External")
                return { model, commands: [LoadHref({ href: request.href })] };
            const href = request.url.pathname + Option.getOrElse(request.url.search, () => "");
            return {
                model,
                commands: [
                    SERVER_PATH.test(request.url.pathname)
                        ? LoadHref({ href })
                        : Navigate({ href }),
                ],
            };
        },
        CompletedNavigate: () => ({ model }),
        CompletedMountBackdrop: () => ({ model }),
        ClickedDemo: () => ({
            model: { ...model, demo: model.demo === "down" ? "recovered" : "down" },
        }),
        Ticked: ({ now }) => {
            const next = { ...model, now };
            if (model.route._tag === "Status")
                return { model: next, commands: [LoadPublic({ slug: model.route.slug })] };
            if (model.session !== SESSION.SignedIn) return { model: next };
            return {
                model: next,
                commands: [
                    LoadMonitors(),
                    ...(model.route._tag === "Settings" ? [LoadWorkspace()] : []),
                    ...(model.route._tag === "Monitor" ? [LoadDetail({ id: model.route.id })] : []),
                ],
            };
        },

        LoadedSession: ({ user }) =>
            user === null
                ? { model: signedOut(model) }
                : {
                      model: { ...model, session: SESSION.SignedIn, user },
                      commands: [
                          ...reload({ ...model, session: SESSION.SignedIn, user }),
                          ...(isAuthRoute(model.route) ? [Navigate({ href: signedInHome() })] : []),
                      ],
                  },
        SucceededAuth: ({ user }) => ({
            model: {
                ...model,
                session: SESSION.SignedIn,
                user,
                returnTo: null,
                notice: null,
                instance: model.instance && { ...model.instance, setupNeeded: false },
                busy: model.busy.filter((k) => !k.startsWith("form:s")),
                errors: clearPrefix(model.errors, "form:s", "form:provider"),
                fields: clearPrefix(model.fields, "signin.", "signup.", "setup."),
            },
            commands: [
                ...reload({ ...model, session: SESSION.SignedIn }),
                ...(isAuthRoute(model.route) ? [Navigate({ href: model.returnTo ?? "/" })] : []),
            ],
        }),
        LoadedWorkspace: ({ workspace }) => ({
            model: { ...model, workspace, errors: withError(model, "workspace", null) },
            commands: [
                ...(settingsTab(model.route) === "team"
                    ? [LoadTeam({ orgId: workspace.org.id })]
                    : []),
                ...(settingsTab(model.route) === "api-keys" && workspace.role !== "member"
                    ? [LoadApiKeys({ orgId: workspace.org.id })]
                    : []),
                ...(settingsTab(model.route) === "mail" && workspace.role !== "member"
                    ? [LoadSmtp()]
                    : []),
            ],
        }),
        LoadedInstance: ({ instance }) =>
            instance.domainSlug !== null && model.route._tag === "Home"
                ? {
                      model: {
                          ...model,
                          instance,
                          route: AppRoute.Status({ slug: instance.domainSlug }),
                          publicState: "loading",
                      },
                      commands: [LoadPublic({ slug: instance.domainSlug })],
                  }
                : {
                      model: { ...model, instance },
                      commands:
                          model.route._tag === "Setup" && !instance.setupNeeded
                              ? [Replace({ href: "/signin" })]
                              : [],
                  },
        CheckedSetupLink: ({ works }) => ({
            model: {
                ...model,
                setupLink: works ? ("works" as const) : ("none" as const),
                errors: withError(model, "form:setup", null),
            },
        }),
        SubmittedSetup: () => {
            const built = setupPayload(model.fields);
            return built.ok
                ? {
                      model: {
                          ...model,
                          busy: [...model.busy, "form:setup"],
                          errors: withError(model, "form:setup", null),
                      },
                      commands: [CreateFirstAccount(built.value)],
                  }
                : { model: { ...model, errors: withError(model, "form:setup", built.error) } };
        },
        FinishedSetup: ({ notice }) => ({
            model: {
                ...model,
                notice,
                instance: model.instance && { ...model.instance, setupNeeded: false },
                busy: same(model.busy, "form:setup"),
                fields: clearPrefix(model.fields, "setup."),
            },
            commands: [Navigate({ href: "/signin" })],
        }),
        SubmittedImportPreview: () => {
            const f = model.fields;
            const source = f["import.source"] || "uptime-kuma";
            const login = source === "checkmate" && (f["import.url"] ?? "").trim() !== "";
            if (login && ((f["import.email"] ?? "").trim() === "" || !f["import.password"]))
                return {
                    model: {
                        ...model,
                        errors: withError(
                            model,
                            "import:preview",
                            "Enter the email and password you sign in to Checkmate with.",
                        ),
                    },
                };
            return {
                model: {
                    ...model,
                    busy: [...model.busy, "import:preview"],
                    errors: withError(model, "import:preview", null),
                    fields: withoutKey(model.fields, "import.password"),
                },
                commands: [
                    PreviewImport({
                        source,
                        text: login ? "" : (f["import.text"] ?? "").trim(),
                        baseUrl: login ? f["import.url"]!.trim() : "",
                        email: login ? f["import.email"]!.trim() : "",
                        password: login ? f["import.password"]! : "",
                    }),
                ],
            };
        },
        LoadedImportPreview: ({ preview }) => ({
            model: {
                ...model,
                importPreview: preview,
                importReport: null,
                busy: same(model.busy, "import:preview"),
                errors: withError(model, "import:preview", null),
            },
        }),
        ClickedImportApply: () =>
            model.importPreview === null
                ? { model }
                : {
                      model: {
                          ...model,
                          busy: [...model.busy, "import:apply"],
                          errors: withError(model, "import:apply", null),
                      },
                      commands: [ApplyImport({ token: model.importPreview.token })],
                  },
        LoadedImportReport: ({ report }) => ({
            model: {
                ...model,
                importPreview: null,
                importReport: report,
                busy: same(model.busy, "import:apply"),
                errors: withError(model, "import:apply", null),
                fields: clearPrefix(model.fields, "import."),
            },
            commands: reload(model),
        }),
        ClickedImportSource: ({ source }) => ({
            model: {
                ...model,
                importPreview: null,
                importReport: null,
                fields: { ...clearPrefix(model.fields, "import."), "import.source": source },
                errors: withError(model, "import:preview", null),
            },
        }),
        ClickedImportAgain: () => ({
            model: {
                ...model,
                importPreview: null,
                importReport: null,
                fields: clearPrefix(model.fields, "import.text", "import.password"),
                errors: withError(
                    { ...model, errors: withError(model, "import:preview", null) },
                    "import:apply",
                    null,
                ),
            },
        }),
        SubmittedDomain: ({ pageId }) => {
            const page = model.pages.find((p) => p.id === pageId);
            const domain = (model.fields[`domain.${pageId}`] ?? page?.domain ?? "").trim();
            return mutate(model, "form:domain", "setPageDomain", { id: pageId, domain });
        },
        ClickedVerifyDomain: ({ pageId }) => ({
            model: {
                ...model,
                busy: [...model.busy, `domain:${pageId}`],
                errors: withError(model, `domain:${pageId}`, null),
                tests: withoutKey(model.tests, `domain:${pageId}`),
            },
            commands: [VerifyDomain({ pageId })],
        }),
        VerifiedDomain: ({ pageId, verified, error }) => ({
            model: {
                ...model,
                busy: same(model.busy, `domain:${pageId}`),
                tests: {
                    ...model.tests,
                    [`domain:${pageId}`]: verified ? "ok" : (error ?? "Not verified yet"),
                },
            },
            commands: verified ? [LoadAdmin()] : [],
        }),
        LoadedSmtp: ({ smtp }) => ({
            model: { ...model, smtp, errors: withError(model, "smtp", null) },
        }),
        SubmittedSmtp: () =>
            submit(model, "form:smtp", "saveSmtp", smtpPayload(model.fields, model.smtp)),
        ClickedTestSmtp: () => ({
            model: {
                ...model,
                busy: [...model.busy, "test:smtp"],
                errors: withError(model, "test:smtp", null),
                tests: withoutKey(model.tests, "smtp"),
            },
            commands: [TestSmtp()],
        }),
        LoadedApiKeys: ({ apiKeys }) => ({
            model: { ...model, apiKeys, errors: withError(model, "apikeys", null) },
        }),
        SubmittedApiKey: () => {
            if (!model.workspace) return { model };
            const built = apiKeyPayload(model.fields);
            return built.ok
                ? {
                      model: {
                          ...model,
                          busy: [...model.busy, "form:apikey"],
                          errors: withError(model, "form:apikey", null),
                      },
                      commands: [CreateApiKey({ payload: built.value })],
                  }
                : { model: { ...model, errors: withError(model, "form:apikey", built.error) } };
        },
        CreatedApiKey: ({ name, secret }) => ({
            model: {
                ...model,
                busy: same(model.busy, "form:apikey"),
                fields: clearPrefix(model.fields, "apikey."),
                creating: null,
                newKey: { name, secret },
            },
            commands: model.workspace ? [LoadApiKeys({ orgId: model.workspace.org.id })] : [],
        }),
        DismissedNewKey: () => ({ model: { ...model, newKey: null } }),
        ClickedRevokeKey: ({ id }) => ({ model: { ...model, revoking: id } }),
        ClickedCancelRevoke: () => ({ model: { ...model, revoking: null } }),
        ClickedOpenCreate: ({ kind }) => ({
            model: {
                ...model,
                creating: kind,
                errors: withError(model, CREATE[kind]?.scope ?? "", null),
            },
        }),
        ClickedAddChannel: ({ kind }) => ({
            model: {
                ...model,
                creating: "channel",
                fields: { ...model.fields, "channel.kind": kind },
                errors: withError(model, CREATE.channel.scope, null),
            },
        }),
        ClickedCloseCreate: () => ({ model: { ...model, creating: null } }),
        ClickedAskDelete: ({ kind, id, name }) => ({
            model: { ...model, editing: null, confirm: { kind, id, name } },
        }),
        ClickedCancelConfirm: () => ({ model: { ...model, confirm: null } }),
        ConfirmedDelete: () =>
            model.confirm === null
                ? { model }
                : update({ ...model, confirm: null }, confirmed(model.confirm)),
        ClickedConfirmRevoke: ({ id }) =>
            mutate({ ...model, revoking: null }, "apikeys:list", "revokeKey", { id }),
        ClickedCopy: ({ id, text }) => ({
            model: { ...model, done: withoutKey(model.done, `copy:${id}`) },
            commands: [CopyText({ id, text })],
        }),
        CompletedCopy: ({ id }) => ({
            model: { ...model, done: { ...model.done, [`copy:${id}`]: "Copied" } },
        }),
        LoadedOAuthClient: ({ name }) => ({
            model: { ...model, oauthClient: name, errors: withError(model, "oauth", null) },
        }),
        ClickedConsent: ({ accept }) => ({
            model: {
                ...model,
                busy: [...model.busy, "oauth"],
                errors: withError(model, "oauth", null),
            },
            commands: [AnswerConsent({ accept })],
        }),
        CompletedOAuthStep: ({ href }) => ({ model, commands: [LoadHref({ href })] }),
        LoadedPasskeys: ({ passkeys }) => ({
            model: { ...model, passkeys, errors: withError(model, "passkeys", null) },
        }),
        ToggledSidebar: () => ({
            model: { ...model, collapsed: !model.collapsed },
            commands: [SaveSidebar({ collapsed: !model.collapsed })],
        }),
        SavedSidebar: () => ({ model }),
        SetNav: ({ open }) => ({ model: { ...model, navOpen: open } }),
        LoadedTeam: ({ team }) => ({
            model: { ...model, team, errors: withError(model, "team", null) },
        }),
        LoadedInvite: ({ invite }) => ({
            model: { ...model, invite, errors: withError(model, "invite", null) },
        }),
        ClickedSignOut: () => ({ model, commands: [SignOut()] }),
        CompletedSignOut: () => ({
            model: { ...signedOut(model), returnTo: null, route: AppRoute.Home() },
            commands: [Navigate({ href: "/" })],
        }),

        UpdatedField: ({ key, value }) => ({
            model: { ...model, fields: { ...model.fields, [key]: value } },
        }),
        ToggledPick: ({ key, value }) => {
            const chosen = model.picks[key] ?? [];
            return {
                model: {
                    ...model,
                    picks: {
                        ...model.picks,
                        [key]: chosen.includes(value) ? same(chosen, value) : [...chosen, value],
                    },
                },
            };
        },
        SubmittedSignIn: () => {
            const built = signInPayload(model.fields);
            return built.ok
                ? {
                      model: {
                          ...model,
                          busy: [...model.busy, "form:signin"],
                          errors: withError(model, "form:signin", null),
                      },
                      commands: [SignIn(built.value)],
                  }
                : { model: { ...model, errors: withError(model, "form:signin", built.error) } };
        },
        ClickedPasskeySignIn: () => ({
            model: {
                ...model,
                notice: null,
                busy: [...model.busy, "form:signin"],
                errors: withError(model, "form:signin", null),
            },
            commands: [SignInWithPasskey()],
        }),
        ClickedAddPasskey: () => ({
            model: {
                ...model,
                done: withoutKey(model.done, "passkey"),
                busy: [...model.busy, "passkey"],
                errors: withError(model, "passkey", null),
            },
            commands: [AddPasskey()],
        }),
        CompletedAddPasskey: () => ({
            model: {
                ...model,
                busy: same(model.busy, "passkey"),
                done: { ...model.done, passkey: "Passkey added. Next time, sign in with it." },
            },
            commands: [LoadPasskeys()],
        }),
        SubmittedForgotPassword: () => {
            const email = (model.fields["forgot.email"] ?? "").trim();
            return email === ""
                ? {
                      model: {
                          ...model,
                          errors: withError(model, "form:forgot", "Enter your email"),
                      },
                  }
                : {
                      model: {
                          ...model,
                          notice: null,
                          busy: [...model.busy, "form:forgot"],
                          errors: withError(model, "form:forgot", null),
                      },
                      commands: [RequestPasswordReset({ email })],
                  };
        },
        SentPasswordReset: () => ({
            model: {
                ...model,
                busy: same(model.busy, "form:forgot"),
                notice: "If that address has an account, a reset link is on its way. It works for one hour.",
            },
        }),
        SubmittedResetPassword: () => {
            const newPassword = model.fields["reset.password"] ?? "";
            return newPassword.length < 8
                ? {
                      model: {
                          ...model,
                          errors: withError(model, "form:reset", "Use at least 8 characters"),
                      },
                  }
                : {
                      model: {
                          ...model,
                          busy: [...model.busy, "form:reset"],
                          errors: withError(model, "form:reset", null),
                      },
                      commands: [ResetPassword({ newPassword })],
                  };
        },
        CompletedPasswordReset: () => ({
            model: {
                ...model,
                busy: same(model.busy, "form:reset"),
                fields: clearPrefix(model.fields, "reset."),
                notice: "Password changed. Sign in with the new one.",
            },
            commands: [Navigate({ href: "/signin" })],
        }),
        SubmittedSignUp: () => {
            const built = signUpPayload(model.fields);
            return built.ok
                ? {
                      model: {
                          ...model,
                          busy: [...model.busy, "form:signup"],
                          errors: withError(model, "form:signup", null),
                      },
                      commands: [SignUp(built.value)],
                  }
                : { model: { ...model, errors: withError(model, "form:signup", built.error) } };
        },

        LoadedMonitors: ({ monitors }) => ({
            model: {
                ...model,
                monitors,
                monitorsLoaded: true,
                errors: withError(model, "overview", null),
            },
        }),
        LoadedDetail: ({ id, detail }) =>
            model.route._tag === "Monitor" && model.route.id === id
                ? {
                      model: {
                          ...model,
                          detail: { id, data: detail },
                          errors: withError(model, `detail:${id}`, null),
                      },
                  }
                : { model },
        LoadedAdmin: ({ channels, pages, posts, windows }) => ({
            model: {
                ...model,
                channels,
                pages,
                posts,
                windows,
                adminLoaded: true,
                errors: withError(model, "admin", null),
            },
        }),
        FailedRequest: ({ scope, error, unauthorized }) =>
            unauthorized
                ? { model: signedOut(model) }
                : {
                      model: {
                          ...model,
                          session:
                              scope === "session" && model.session === SESSION.Loading
                                  ? SESSION.SignedOut
                                  : model.session,
                          busy: same(model.busy, scope),
                          errors: withError(model, scope, error),
                      },
                  },

        ClickedCheck: ({ id }) => ({
            model: {
                ...model,
                busy: [...model.busy, `check:${id}`],
                errors: withError(model, `check:${id}`, null),
            },
            commands: [CheckMonitor({ id })],
        }),
        SucceededCheck: ({ id }) => ({
            model: { ...model, busy: same(model.busy, `check:${id}`) },
            commands: [
                LoadMonitors(),
                ...(model.route._tag === "Monitor" ? [LoadDetail({ id: model.route.id })] : []),
            ],
        }),
        ClickedTestChannel: ({ id }) => ({
            model: {
                ...model,
                busy: [...model.busy, `test:${id}`],
                errors: withError(model, `test:${id}`, null),
                tests: clearPrefix(model.tests, id),
            },
            commands: [TestChannel({ id })],
        }),
        ClickedSignChannel: ({ id, name }) => ({
            model: {
                ...model,
                busy: [...model.busy, `sign:${id}`],
                errors: withError(model, `sign:${id}`, null),
            },
            commands: [SignChannel({ id, name })],
        }),
        CreatedChannelSecret: ({ name, secret }) => ({
            model: {
                ...model,
                busy: model.busy.filter((b) => !b.startsWith("sign:")),
                newKey: { name, secret },
            },
        }),
        ClickedToggleWindow: ({ id, active }) =>
            mutate(model, "form:list", "updateWindow", { id, data: { active } }),
        SucceededTestChannel: ({ id, ok, error }) => ({
            model: {
                ...model,
                busy: same(model.busy, `test:${id}`),
                tests: { ...model.tests, [id]: ok ? "ok" : (error ?? "The channel refused it") },
            },
        }),

        ClickedEditMonitor: ({ id }) => {
            const m = model.monitors.find((x) => x.id === id);
            return m
                ? {
                      model: {
                          ...model,
                          editing: id,
                          fields: { ...clearPrefix(model.fields, "set."), ...settingsFields(m) },
                          picks: { ...model.picks, "set.channels": m.channelIds },
                          errors: withError(model, "form:settings", null),
                      },
                  }
                : { model };
        },
        ClickedCancelEdit: () => ({ model: { ...model, editing: null } }),
        SubmittedNewMonitor: () =>
            submit(
                model,
                "form:monitor",
                "createMonitor",
                monitorPayload("monitor.new", model.fields, model.picks, {
                    creating: true,
                }),
            ),
        SubmittedSettings: ({ id }) => {
            const built = monitorPayload("set", model.fields, model.picks, {
                creating: false,
            });
            return submit(
                model,
                "form:settings",
                "updateMonitor",
                built.ok ? { ok: true, value: { id, data: built.value } } : built,
            );
        },
        ClickedPause: ({ id, paused }) =>
            mutate(model, "form:list", "updateMonitor", { id, data: { paused } }),
        ClickedDelete: ({ kind, id }) =>
            mutate(model, "form:list", `delete${kind[0]!.toUpperCase()}${kind.slice(1)}`, { id }),
        SubmittedChannel: () =>
            submit(model, "form:channel", "createChannel", channelPayload(model.fields)),
        SubmittedPage: () => submit(model, "form:page", "createPage", pagePayload(model.fields)),
        SubmittedPageSettings: ({ pageId }) => {
            const page = model.pages.find((p) => p.id === pageId);
            return page
                ? submit(
                      model,
                      "form:pageset",
                      "updatePage",
                      pageSettingsPayload(page, model.fields),
                  )
                : { model };
        },
        SubmittedPagePassword: ({ pageId, clear }) => {
            const password = clear ? "" : (model.fields[`pagepw.${pageId}`] ?? "");
            return !clear && password.length < 6
                ? {
                      model: {
                          ...model,
                          errors: withError(
                              model,
                              "form:pagepw",
                              "A page password needs 6 characters or more",
                          ),
                      },
                  }
                : mutate(model, "form:pagepw", "setPagePassword", { id: pageId, password });
        },
        ClickedBadges: ({ id, enabled, rotate }) =>
            mutate(model, "form:list", "setMonitorBadges", { id, enabled, rotate }),
        SubmittedUnlock: ({ slug }) => {
            const password = model.fields["unlock.password"] ?? "";
            return password === ""
                ? { model: { ...model, errors: withError(model, "unlock", "Enter the password") } }
                : {
                      model: {
                          ...model,
                          busy: [...model.busy, "unlock"],
                          errors: withError(model, "unlock", null),
                      },
                      commands: [UnlockPage({ slug, password })],
                  };
        },
        UnlockedPage: ({ slug }) => ({
            model: {
                ...model,
                busy: same(model.busy, "unlock"),
                fields: clearPrefix(model.fields, "unlock."),
            },
            commands: [LoadPublic({ slug })],
        }),
        ClickedOpenPage: ({ id }) => ({
            model,
            commands: [Navigate({ href: `/status-pages/${id}` })],
        }),
        SubmittedGroup: ({ pageId }) => {
            const page = model.pages.find((p) => p.id === pageId);
            const name = (model.fields[`group.${pageId}.name`] ?? "").trim();
            const monitorIds = model.picks[`group.${pageId}.monitors`] ?? [];
            if (!page) return { model };
            if (name === "")
                return {
                    model: { ...model, errors: withError(model, "form:group", "Name the group") },
                };
            if (monitorIds.length === 0)
                return {
                    model: {
                        ...model,
                        errors: withError(model, "form:group", "Choose at least one monitor"),
                    },
                };
            return mutate(model, "form:group", "updatePage", {
                id: pageId,
                data: { groups: [...page.groups, { name, monitorIds }] },
            });
        },
        ClickedRemoveGroup: ({ pageId, index }) => {
            const page = model.pages.find((p) => p.id === pageId);
            return page
                ? mutate(model, "form:group", "updatePage", {
                      id: pageId,
                      data: { groups: page.groups.filter((_, i) => i !== index) },
                  })
                : { model };
        },
        SubmittedPost: ({ pageId }) =>
            submit(model, "form:post", "createPost", postPayload(pageId, model.fields)),
        ClickedResolvePost: ({ id, resolved }) =>
            mutate(model, "form:list", "updatePost", { id, data: { resolved } }),
        SubmittedWindow: () =>
            submit(model, "form:window", "createWindow", windowPayload(model.fields, model.picks)),
        SubmittedInvite: () =>
            model.workspace
                ? submit(
                      model,
                      "form:team",
                      "inviteMember",
                      invitePayload(model.fields, model.workspace.org.id),
                  )
                : { model },
        SubmittedProfile: () =>
            submit(
                model,
                "form:profile",
                "updateProfile",
                profilePayload(model.fields, model.user?.name ?? ""),
            ),
        SubmittedPassword: () =>
            submit(model, "form:password", "changePassword", passwordPayload(model.fields)),
        ClickedDeletePasskey: ({ id }) => mutate(model, "passkeys:list", "deletePasskey", { id }),
        ClickedUnlink: ({ id }) => mutate(model, "methods:list", "unlinkAccount", { id }),
        LoadedAccounts: ({ accounts }) => ({
            model: { ...model, accounts, errors: withError(model, "methods:list", null) },
        }),
        ClickedLinkProvider: ({ id }) => ({
            model: { ...model, errors: withError(model, "form:provider", null) },
            commands: [LinkProvider({ provider: id })],
        }),
        DismissedClaimed: () => ({ model: { ...model, claimed: false } }),
        ClickedProvider: ({ id }) => ({
            model: { ...model, errors: withError(model, "form:provider", null) },
            commands: [
                SignInWithProvider({
                    provider: id,
                    returnTo: model.returnTo,
                    selfHosted: model.instance?.edition === "self-hosted",
                    team: model.fields["setup.team"] ?? "",
                }),
            ],
        }),
        ClickedRevokeOthers: () => mutate(model, "form:sessions", "revokeOthers", {}),
        ChangedMemberRole: ({ memberId, role }) =>
            model.workspace
                ? mutate(model, "team:list", "updateRole", {
                      memberId,
                      role,
                      organizationId: model.workspace.org.id,
                  })
                : { model },
        ClickedRemoveMember: ({ memberId }) =>
            model.workspace
                ? mutate(model, "team:list", "removeMember", {
                      memberIdOrEmail: memberId,
                      organizationId: model.workspace.org.id,
                  })
                : { model },
        ClickedCancelInvitation: ({ id }) =>
            mutate(model, "team:list", "cancelInvitation", { invitationId: id }),
        ClickedAcceptInvite: ({ id }) => mutate(model, "invite:answer", "acceptInvite", { id }),
        ClickedDeclineInvite: ({ id }) => mutate(model, "invite:answer", "declineInvite", { id }),
        ChangedOrg: ({ id }) =>
            id === model.workspace?.org.id
                ? { model }
                : mutate(model, "org:switch", "switchOrg", { id }),
        SucceededMutation: ({ op, scope }) => {
            const prefixes = FORM_PREFIX[op] ?? [];
            const switched = SWITCHES.includes(op);
            const leaves = switched || op === "declineInvite";
            const next: Model = {
                ...(switched ? { ...model, ...noOrg } : model),
                returnTo: op === "acceptInvite" || op === "declineInvite" ? null : model.returnTo,
                busy: same(model.busy, scope),
                errors: withError(model, scope, null),
                done: DONE[op] ? { ...model.done, [scope]: DONE[op] } : model.done,
                user:
                    op === "updateProfile" && model.user
                        ? {
                              ...model.user,
                              name: (model.fields["profile.name"] ?? model.user.name).trim(),
                          }
                        : model.user,
                fields: clearPrefix(model.fields, ...prefixes),
                picks: clearPrefix(model.picks, ...prefixes),
                editing: op === "updateMonitor" ? null : model.editing,
                creating: Object.values(CREATE).some((c) => c.op === op) ? null : model.creating,
            };
            const where =
                (leaves && (model.route._tag === "Invite" || model.route._tag === "Monitor")) ||
                (op === "deleteMonitor" && model.route._tag === "Monitor");
            return {
                model: next,
                commands: [
                    ...(op === "declineInvite"
                        ? []
                        : reload(where ? { ...next, route: AppRoute.Home() } : next)),
                    ...(where ? [Navigate({ href: "/" })] : []),
                    // Also drops the reason of a refused link from the address: it may have been this method.
                    ...(op === "unlinkAccount" &&
                    model.route._tag === "Settings" &&
                    settingsTab(model.route) === "profile"
                        ? [Replace({ href: "/settings/profile" })]
                        : []),
                ],
            };
        },

        LoadedPublic: ({ page }) => ({
            model: { ...model, publicState: "ready", publicPage: page },
        }),
        FailedPublic: ({ notFound }) => ({
            model:
                model.publicPage !== null && !notFound
                    ? model
                    : {
                          ...model,
                          publicState: notFound ? "notFound" : "failed",
                          publicPage: notFound ? null : model.publicPage,
                      },
        }),
    });

export const emptyModel = (route: AppRoute, now: number, collapsed = false): Model => ({
    route,
    collapsed,
    navOpen: false,
    done: {},
    now,
    session: SESSION.Loading,
    user: null,
    ...noOrg,
    setupLink: route._tag === "Setup" ? "checking" : "none",
    oauthClient: null,
    instance: null,
    returnTo: route._tag === "Invite" ? `/invite/${route.id}` : null,
    claimed: false,
    fields: {},
    picks: {},
    busy: [],
    errors: {},
    tests: {},
    publicState: route._tag === "Status" ? "loading" : "idle",
    publicPage: null,
    demo: "idle",
    notice: null,
});

export function screenOf(model: Model): "loading" | "signIn" | AppRoute["_tag"] {
    let screen = accountScreen(model);
    // With password sign-in off there is no password to reset.
    if (
        model.instance?.passwordSignIn === false &&
        (screen === "ForgotPassword" || screen === "ResetPassword")
    )
        screen = model.session === SESSION.SignedIn ? "Home" : "SignIn";
    // With no account there is nothing to sign in to: every way in shows how to make one.
    const wayIn = screen === "signIn" || screen === "SignIn" || screen === "SignUp";
    // Until the server has answered, nobody knows which ways in it has.
    if (wayIn && model.instance === null && model.errors.instance === undefined) return "loading";
    return wayIn && model.instance?.setupNeeded ? "Setup" : screen;
}

function accountScreen(model: Model): "loading" | "signIn" | AppRoute["_tag"] {
    if (model.route._tag === "Setup") {
        if (model.instance?.setupNeeded) return "Setup";
        return model.errors.instance === undefined ? "loading" : "SignIn";
    }
    if (model.route._tag === "Invite" && model.session === SESSION.Loading) return "loading";
    if (needsAccount(model.route)) {
        if (model.session === SESSION.Loading) return "loading";
        if (model.session === SESSION.SignedOut) return "signIn";
    }
    if (model.route._tag === "Landing") {
        if (model.instance === null && model.errors.instance === undefined) return "loading";
        if (model.instance?.edition !== "self-hosted") return "Landing";
        return model.session === SESSION.SignedIn ? "Home" : "SignIn";
    }
    if (model.route._tag === "Home" && model.session === SESSION.SignedOut) {
        if (model.instance === null && model.errors.instance === undefined) return "loading";
        if (model.instance?.edition === "self-hosted") return "SignIn";
    }
    return model.route._tag;
}
