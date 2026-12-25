import { Option } from "effect";
import type { Update } from "foldkit";
import { isAdmin, Message, SESSION, type Model } from "./model";
import {
    AddLocation,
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
    LoadChannels,
    LoadLocations,
    LoadSmtp,
    LoadMonitors,
    LoadOAuthClient,
    LoadPasskeys,
    LoadPublic,
    LoadPagePreview,
    LoadTeam,
    LoadWorkspace,
    LookAtPage,
    Navigate,
    scrollToHash,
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
    TestLocationMail,
    TestSmtp,
    UnlockPage,
    Subscribe,
    LoadSubscribers,
    DownloadCsv,
    VerifyDomain,
    type SavedMonitor,
    WaitForTyping,
} from "./commands";
import { csvOf } from "./shared/csv";
import {
    apiKeyPayload,
    channelFields,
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
    withSaved,
    type Built,
} from "./forms";
import { hasSetting, isMonitorType } from "./shared/monitor-types";
import type { Channel, StatusPage } from "./schemas";
import { AppRoute, needsAccount, placeOf, settingsTab, urlToRoute } from "./route";
import { ssoError } from "./view/sso";
import { fillList, searchUpdate } from "./search";
import { emptySearch } from "./search-model";
import { SERVER_LOCATION } from "./shared/locations";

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
    ...(model.route._tag === "StatusPage"
        ? [LoadSubscribers({ pageId: model.route.id }), LoadPagePreview({ pageId: model.route.id })]
        : []),
];

const enter = (model: Model, route: AppRoute) => {
    if (route._tag === "Status") return [LoadPublic({ slug: route.slug })];
    if (route._tag === "Setup")
        return model.instance?.setupNeeded === false
            ? [Replace({ href: "/signin" })]
            : [CheckSetupLink()];
    if (model.session !== SESSION.SignedIn) return [];
    if (route._tag === "Settings")
        return [
            LoadWorkspace(),
            ...tabCommands(route),
            ...(settingsTab(route) === "locations" ? [LoadLocations()] : []),
        ];
    if (route._tag === "Invite") return [LoadInvite({ id: route.id })];
    if (route._tag === "OAuthConsent") return [LoadOAuthClient()];
    if (route._tag === "StatusPage")
        return [LoadSubscribers({ pageId: route.id }), LoadPagePreview({ pageId: route.id })];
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

const picksFor = (model: Model, kind: string | null): Model["picks"] =>
    kind === "monitor"
        ? { ...model.picks, "monitor.new.locations": [SERVER_LOCATION] }
        : model.picks;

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
    look: null,
    importPreview: null,
    importReport: null,
    channels: [],
    pages: [],
    posts: [],
    windows: [],
    subscribers: null,
    locations: null,
    newLocation: null,
    pagePreview: null,
    adminLoaded: false,
    search: emptySearch,
};

const lookForm = (key: string) => /^(monitor\.new|set)\.(?:type|url)$/.exec(key)?.[1];

const withoutLook = (model: Model): Model => ({
    ...model,
    look: null,
    fields:
        model.look?.page && model.fields["monitor.new.name"] === model.look.page.name
            ? withoutKey(model.fields, "monitor.new.name")
            : model.fields,
});

const lookWhenTyped = (model: Model, key: string): Result => {
    const form = lookForm(key);
    if (!form) return { model };
    const type = model.fields[`${form}.type`] ?? "";
    const follows = isMonitorType(type) && hasSetting(type, "statusPage");
    const saved = model.monitors.find((m) => form === "set" && m.id === model.editing);
    const url = model.fields[`${form}.url`]?.trim() || (saved?.target ?? "");
    if (follows && model.look?.url === url) return { model };
    // The name that came from the last page goes with it. One that was typed stays.
    const name = `${form}.name`;
    const taken =
        form === "monitor.new" && model.look?.page && model.fields[name] === model.look.page.name;
    const fields = taken ? withoutKey(model.fields, name) : model.fields;
    // Each address starts from the saved choice, or from none: what was chosen on another page is not on this one.
    const components = saved?.components.map((c) => c.id) ?? [];
    const picks = {
        ...model.picks,
        [`${form}.components`]: components,
        [`${form}.componentsBefore`]: components,
    };
    // Until there is a dot, as in status.example.com, it is not an address yet.
    if (!follows || !/[^.]\.[^.]|^https?:\/\/[^/]/i.test(url))
        return { model: { ...model, fields, picks, look: null } };
    return {
        model: {
            ...model,
            fields,
            picks,
            look: { url, page: null, error: null },
        },
        commands: [WaitForTyping({ url })],
    };
};

const signedOut = (model: Model): Model => ({
    ...model,
    session: SESSION.SignedOut,
    user: null,
    returnTo: placeOf(model.route) ?? model.returnTo,
    ...noOrg,
    tests: {},
    busy: [],
    // About the server, not the person: the sign-in page waits for the server unless this says it did not answer,
    // and the setup link is checked while the session loads.
    errors: Object.fromEntries(
        Object.entries(model.errors).filter(([key]) => key === "instance" || key === "form:setup"),
    ),
    claimed: false,
});

/** Several requests can find the session gone, in any order. What the first one said must stay. */
const sessionEnded = (model: Model, change: boolean): Result => {
    const out = model.session === SESSION.SignedOut ? model : signedOut(model);
    if (!change) return { model: out };
    const told = {
        ...out,
        errors: withError(
            out,
            "form:signin",
            "Your session ended, so your last change was not saved. Sign in and make it again.",
        ),
    };
    return {
        model: told,
        commands: ["signIn", "SignIn"].includes(screenOf(told))
            ? []
            : [Navigate({ href: "/signin" })],
    };
};

const FORM_PREFIX: Record<string, string[]> = {
    createMonitor: ["monitor.new."],
    updateMonitor: ["set."],
    addLocation: ["location.new."],
    saveLocation: ["location.edit."],
    createChannel: ["channel."],
    updateChannel: ["channelset."],
    saveAndTestChannel: ["channelset."],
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
    location: { scope: "form:location", op: "addLocation" },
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

/**
 * The lists with the row a save answered with. They load again after it, and a form opened before they arrive must
 * not start on the old values: saving it would undo the change.
 */
const withAnswer = (model: Model, op: string, answer: unknown): Partial<Model> => {
    if (op === "updateMonitor") {
        const row = answer as SavedMonitor;
        return { monitors: model.monitors.map((m) => (m.id === row.id ? withSaved(m, row) : m)) };
    }
    if (op === "updatePage") {
        const row = answer as StatusPage;
        return { pages: model.pages.map((p) => (p.id === row.id ? { ...p, ...row } : p)) };
    }
    const row = answer as Channel;
    return { channels: model.channels.map((c) => (c.id === row.id ? { ...c, ...row } : c)) };
};

const DONE: Record<string, string> = {
    updateProfile: "Name saved.",
    changePassword: "Password changed. Other devices are signed out.",
    revokeOthers: "Signed out of your other sessions.",
    saveSmtp: "Mail settings saved.",
    updatePage: "Saved.",
};

const SERVER_PATH =
    /^\/(api|badge|mcp|\.well-known)(\/|$)|^\/status\/[^/]+\/rss$|^\/changelog\.xml$/;

const testing = (model: Model, id: string): Model => ({
    ...model,
    busy: [...model.busy, `test:${id}`],
    errors: withError(model, `test:${id}`, null),
    tests: clearPrefix(model.tests, id),
});

export const update = (model: Model, message: Message): Result =>
    Message.match<Result>(message, {
        ChangedUrl: ({ url }) => {
            const route = urlToRoute(url);
            const { opening } = model.search;
            const next: Model = {
                ...withoutLook(model),
                // The same clean slate as ClickedOpenCreate gives a form.
                errors: opening ? withError(model, CREATE[opening]!.scope, null) : model.errors,
                route,
                returnTo:
                    model.session === SESSION.SignedIn
                        ? model.returnTo
                        : (placeOf(route) ?? model.returnTo),
                navOpen: false,
                setupLink: route._tag === "Setup" ? ("checking" as const) : ("none" as const),
                editing: null,
                newKey:
                    (route._tag === "Settings" && settingsTab(route) === "api-keys") ||
                    route._tag === "Notifications"
                        ? model.newKey
                        : null,
                revoking: null,
                creating: opening,
                picks: picksFor(model, opening),
                confirm: null,
                newLocation:
                    route._tag === "Settings" && settingsTab(route) === "locations"
                        ? model.newLocation
                        : null,
                search: { ...emptySearch, said: model.search.said },
                publicState: route._tag === "Status" ? "loading" : model.publicState,
                publicPage: route._tag === "Status" ? null : model.publicPage,
            };
            const redirect = model.session === SESSION.SignedIn && isAuthRoute(route);
            const opened =
                opening === "monitor" ? lookWhenTyped(next, "monitor.new.url") : { model: next };
            return {
                model: { ...opened.model, picks: next.picks },
                commands: redirect
                    ? [Navigate({ href: "/" })]
                    : [...enter(next, route), ...scrollToHash(url), ...(opened.commands ?? [])],
            };
        },
        ClickedLink: ({ request }) => {
            // The preview is for looking at: its links would replace it with another screen.
            if (model.route._tag === "Preview") return { model };
            if (request._tag === "External")
                return { model, commands: [LoadHref({ href: request.href })] };
            const href =
                request.url.pathname +
                Option.getOrElse(request.url.search, () => "") +
                Option.match(request.url.hash, { onNone: () => "", onSome: (hash) => `#${hash}` });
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
        CompletedMountPreview: () => ({ model }),
        // A late answer for a page the person has left must not replace the one they are on.
        LoadedPagePreview: ({ pageId, page }) =>
            model.route._tag === "StatusPage" && model.route.id === pageId
                ? {
                      model: {
                          ...model,
                          pagePreview: { pageId, page },
                          errors: withError(model, `preview:${pageId}`, null),
                      },
                  }
                : { model },
        ReceivedPreview: ({ page, now }) => ({ model: { ...model, framed: page, now } }),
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
                    // So does whether an alert got through.
                    ...(model.channels.length > 0 &&
                    (model.route._tag === "Notifications" ||
                        (model.route._tag === "Home" && isAdmin(model)))
                        ? [LoadChannels()]
                        : []),
                    // Whether a location is there changes by itself, and so does whether its mail got through.
                    ...(model.locations?.some((l) => !l.builtin) &&
                    (model.route._tag === "Monitor" ||
                        (model.route._tag === "Home" && isAdmin(model)) ||
                        (model.route._tag === "Settings" &&
                            settingsTab(model.route) === "locations"))
                        ? [LoadLocations()]
                        : []),
                    ...(model.route._tag === "Settings" ? [LoadWorkspace()] : []),
                    ...(model.route._tag === "Monitor" ? [LoadDetail({ id: model.route.id })] : []),
                ],
            };
        },

        LoadedSession: ({ user }) =>
            user === null
                ? { model: signedOut(model) }
                : {
                      model: { ...model, session: SESSION.SignedIn, user, returnTo: null },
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
            model: fillList({
                ...model,
                workspace,
                errors: withError(model, "workspace", null),
            }).model,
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
                : model.route._tag === "Setup" && !instance.setupNeeded
                  ? { model: { ...model, instance }, commands: [Replace({ href: "/signin" })] }
                  : fillList({ ...model, instance }),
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
        // Only this: an answer that was on its way during a save would put the old settings back.
        LoadedChannels: ({ channels }) => ({
            model: {
                ...model,
                channels: model.channels.map((c) => ({
                    ...c,
                    lastFailure: channels.find((x) => x.id === c.id)?.lastFailure ?? null,
                })),
                errors: withError(model, "channels", null),
            },
        }),
        LoadedLocations: ({ locations }) => ({
            model: { ...model, locations, errors: withError(model, "locations", null) },
        }),
        SubmittedLocation: () => {
            const name = (model.fields["location.new.name"] ?? "").trim();
            if (name === "")
                return {
                    model: {
                        ...model,
                        errors: withError(model, "form:location", "Give the location a name"),
                    },
                };
            return {
                model: {
                    ...model,
                    busy: [...model.busy, "form:location"],
                    errors: withError(model, "form:location", null),
                },
                commands: [
                    AddLocation({
                        name,
                        channelId: model.fields["location.new.channel"] || null,
                    }),
                ],
            };
        },
        CreatedLocation: ({ name, command }) => ({
            model: {
                ...model,
                busy: same(model.busy, "form:location"),
                fields: clearPrefix(model.fields, "location.new."),
                creating: null,
                newLocation: { name, command },
            },
            commands: [LoadLocations()],
        }),
        DismissedNewLocation: () => ({ model: { ...model, newLocation: null } }),
        ClickedEditLocation: ({ id }) => {
            const l = model.locations?.find((x) => x.id === id);
            // While the form still saves, the answer would close this one.
            return l && !model.busy.includes("form:locationEdit")
                ? {
                      model: {
                          ...model,
                          editing: `location:${id}`,
                          fields: {
                              ...clearPrefix(model.fields, "location.edit."),
                              "location.edit.name": l.name,
                              "location.edit.channel": l.channelId ?? "",
                          },
                          errors: withError(model, "form:locationEdit", null),
                      },
                  }
                : { model };
        },
        SubmittedLocationSettings: ({ id }) =>
            mutate(model, "form:locationEdit", "saveLocation", {
                id,
                name: model.fields["location.edit.name"] ?? "",
                ...(id === SERVER_LOCATION
                    ? {}
                    : { channelId: model.fields["location.edit.channel"] || null }),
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
        ClickedOpenCreate: ({ kind }) => {
            const next = {
                ...model,
                picks: picksFor(model, kind),
                creating: kind,
                errors: withError(model, CREATE[kind]?.scope ?? "", null),
            };
            // An address left in the form from before is looked at again.
            if (kind !== "monitor") return { model: next };
            const looked = lookWhenTyped({ ...next, look: null }, "monitor.new.url");
            return { ...looked, model: { ...looked.model, picks: next.picks } };
        },
        ClickedAddChannel: ({ kind }) => ({
            model: {
                ...model,
                creating: "channel",
                fields: { ...model.fields, "channel.kind": kind },
                errors: withError(model, CREATE.channel.scope, null),
            },
        }),
        ClickedCloseCreate: () => ({ model: { ...withoutLook(model), creating: null } }),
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

        UpdatedField: ({ key, value }) =>
            lookWhenTyped({ ...model, fields: { ...model.fields, [key]: value } }, key),
        PausedTyping: ({ url }) => ({
            model,
            commands: model.look?.url === url ? [LookAtPage({ url })] : [],
        }),
        LookedAtPage: ({ url, page }) => {
            if (model.look?.url !== url) return { model };
            if (model.editing === null && model.creating !== "monitor") return { model };
            const form = model.editing === null ? "monitor.new" : "set";
            const key = `${form}.components`;
            const listed = new Set(page.components.map((c) => c.id));
            const saved = model.monitors.find((m) => m.id === model.editing);
            // A choice made on another page is dropped. One the saved page no longer lists stays, to be seen.
            const kept =
                page.url === saved?.target ? (model.picks[`${form}.componentsBefore`] ?? []) : [];
            const name = `${form}.name`;
            return {
                model: {
                    ...model,
                    look: { url, page, error: null },
                    picks: {
                        ...model.picks,
                        [key]: (model.picks[key] ?? []).filter(
                            (id) => listed.has(id) || kept.includes(id),
                        ),
                    },
                    fields:
                        form === "set" || model.fields[name]?.trim()
                            ? model.fields
                            : { ...model.fields, [name]: page.name },
                },
            };
        },
        FailedLook: ({ url, error, unauthorized }) =>
            unauthorized
                ? sessionEnded(model, false)
                : model.look?.url === url
                  ? { model: { ...model, look: { url, page: null, error } } }
                  : { model },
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

        LoadedMonitors: ({ monitors }) =>
            fillList({
                ...model,
                monitors,
                monitorsLoaded: true,
                errors: withError(model, "overview", null),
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
        LoadedAdmin: ({ channels, pages, posts, windows, locations }) =>
            fillList({
                ...model,
                locations,
                channels,
                pages,
                posts,
                windows,
                adminLoaded: true,
                errors: withError(model, "admin", null),
            }),
        FailedRequest: ({ scope, error, unauthorized, change }) =>
            unauthorized
                ? sessionEnded(model, change === true)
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
                      // The form may be refused for a change someone else made: opened again, it shows that.
                      commands: scope === "form:settings" ? [LoadMonitors()] : [],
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
            model: testing(model, id),
            commands: [TestChannel({ id })],
        }),
        ClickedTestLocationMail: ({ id }) => ({
            model: testing(model, id),
            commands: [TestLocationMail({ id })],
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
            commands: [LoadAdmin()],
        }),
        ClickedToggleWindow: ({ id, active }) =>
            mutate(model, "form:list", "updateWindow", { id, data: { active } }),
        SucceededTestChannel: ({ id, ok, error }) => ({
            model: {
                ...model,
                busy: same(model.busy, `test:${id}`),
                tests: { ...model.tests, [id]: ok ? "ok" : (error ?? "The channel refused it") },
            },
            commands: !ok
                ? []
                : model.channels.some((c) => c.id === id)
                  ? [LoadChannels()]
                  : model.locations?.some((l) => l.id === id)
                    ? [LoadLocations()]
                    : [],
        }),

        ClickedEditMonitor: ({ id }) => {
            const m = model.monitors.find((x) => x.id === id);
            // While the form still saves, the list holds the old values, and the answer would close the form.
            return m && !model.busy.includes("form:settings")
                ? lookWhenTyped(
                      {
                          ...model,
                          editing: id,
                          look: null,
                          fields: { ...clearPrefix(model.fields, "set."), ...settingsFields(m) },
                          picks: {
                              ...model.picks,
                              "set.channels": m.channelIds,
                              "set.locations":
                                  m.locationIds.length === 0 ? [SERVER_LOCATION] : m.locationIds,
                              "set.components": m.components.map((c) => c.id),
                          },
                          errors: withError(model, "form:settings", null),
                      },
                      "set.url",
                  )
                : { model };
        },
        ClickedEditChannel: ({ id }) => {
            const c = model.channels.find((x) => x.id === id);
            // While it still saves, the list holds the old values, and the answer would close the form.
            return c && !model.busy.includes(`channelset:${id}`)
                ? {
                      model: {
                          ...model,
                          editing: id,
                          fields: {
                              ...clearPrefix(model.fields, "channelset."),
                              ...channelFields(c),
                          },
                          errors: withError(model, `channelset:${id}`, null),
                      },
                  }
                : { model };
        },
        SubmittedChannelSettings: ({ id, test }) => {
            const c = model.channels.find((x) => x.id === id);
            return c
                ? submit(
                      model,
                      `channelset:${id}`,
                      test ? "saveAndTestChannel" : "updateChannel",
                      channelPayload(model.fields, c),
                  )
                : { model };
        },
        ClickedCancelEdit: () => ({ model: { ...model, editing: null, look: null } }),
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
        SubmittedSubscribe: ({ slug }) => {
            const email = (model.fields["subscribe.email"] ?? "").trim();
            const { subscribe: _sent, ...done } = model.done;
            return email === ""
                ? {
                      model: {
                          ...model,
                          done,
                          errors: withError(model, "subscribe", "Enter your email address"),
                      },
                  }
                : {
                      model: {
                          ...model,
                          done,
                          busy: [...model.busy, "subscribe"],
                          errors: withError(model, "subscribe", null),
                      },
                      commands: [Subscribe({ slug, email })],
                  };
        },
        Subscribed: () => ({
            model: {
                ...model,
                busy: same(model.busy, "subscribe"),
                fields: clearPrefix(model.fields, "subscribe."),
                done: { ...model.done, subscribe: "Check your inbox to confirm." },
            },
        }),
        LoadedSubscribers: ({ pageId, list }) =>
            model.route._tag === "StatusPage" && model.route.id === pageId
                ? {
                      model: {
                          ...model,
                          subscribers: { pageId, list },
                          errors: withError(model, "subscribers", null),
                      },
                  }
                : { model },
        ClickedExportSubscribers: ({ pageId }) => {
            const page = model.pages.find((p) => p.id === pageId);
            const items =
                model.subscribers?.pageId === pageId ? model.subscribers.list.items : null;
            if (!page || !items) return { model };
            const rows = items.flatMap((s) =>
                s.confirmedAt === null
                    ? []
                    : [[s.email, "confirmed", new Date(s.confirmedAt).toISOString()]],
            );
            return {
                model,
                commands: [
                    DownloadCsv({
                        name: `subscribers-${page.slug}.csv`,
                        text: csvOf([["email", "status", "since"], ...rows]),
                    }),
                ],
            };
        },
        ExportedSubscribers: () => ({ model }),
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
        SucceededMutation: ({ op, scope, answer }) => {
            const channelId = scope.startsWith("channelset:") ? scope.slice(11) : null;
            // Pause is an update too, and the form that sent this may be closed and another one open by now.
            const onLocation = model.editing?.startsWith("location:") === true;
            const closes =
                channelId === null
                    ? scope === "form:settings" &&
                      !onLocation &&
                      !model.channels.some((c) => c.id === model.editing)
                    : channelId === model.editing;
            const edits = op === "updateMonitor" || channelId !== null;
            const answered = edits || op === "updatePage";
            const prefixes = edits && !closes ? [] : (FORM_PREFIX[op] ?? []);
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
                editing: closes || (op === "saveLocation" && onLocation) ? null : model.editing,
                tests: channelId === null ? model.tests : withoutKey(model.tests, channelId),
                ...(answered && answer !== undefined ? withAnswer(model, op, answer) : {}),
                creating: Object.values(CREATE).some((c) => c.op === op) ? null : model.creating,
            };
            const where =
                (leaves && (model.route._tag === "Invite" || model.route._tag === "Monitor")) ||
                (op === "deleteMonitor" && model.route._tag === "Monitor");
            // The test route sends through what is saved, so a test waits for the save.
            const test =
                op === "saveAndTestChannel" && channelId !== null
                    ? update(next, Message.ClickedTestChannel({ id: channelId }))
                    : null;
            return {
                model: test?.model ?? next,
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
                    ...(test?.commands ?? []),
                ],
            };
        },

        GotSearch: ({ message }) => searchUpdate(model, message, update),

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
    returnTo: placeOf(route),
    claimed: false,
    fields: {},
    picks: {},
    busy: [],
    errors: {},
    tests: {},
    publicState: route._tag === "Status" ? "loading" : "idle",
    publicPage: null,
    framed: null,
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
