import { pipe, Schema } from "effect";
import {
    defineRouteUnion,
    literal,
    mapTo,
    oneOf,
    parseUrlWithFallback,
    root,
    slash,
    string,
} from "foldkit/route";

export const AppRoute = defineRouteUnion({
    Home: {},
    /** The landing page at /home, shown even to a signed-in visitor. */
    Landing: {},
    SignIn: {},
    SignUp: {},
    ForgotPassword: {},
    /** Where the emailed reset link lands, with `?token=` in the address. */
    ResetPassword: {},
    Monitor: { id: Schema.String },
    Notifications: {},
    StatusPages: {},
    /** The editor of one status page. */
    StatusPage: { id: Schema.String },
    Maintenance: {},
    /** Old address of the team screen: it redirects to the Team tab of the settings dialog. */
    Team: {},
    /** The settings dialog, open over the app on one of its tabs. */
    Settings: { tab: Schema.String },
    /** Where an emailed invitation lands. It is open to anyone: a signed-out visitor is told to sign in first. */
    Invite: { id: Schema.String },
    /** Where an MCP client sends a signed-in person to allow it in: Better Auth's consent step. */
    OAuthConsent: {},
    /** A public status page, open to anyone. */
    Status: { slug: Schema.String },
    /** A sample status page with made-up data, so a visitor can see one before running a server. */
    Demo: {},
    /** Bring monitors over from Uptime Kuma, Gatus or Checkmate. */
    Import: {},
    /** The migration guides, open to anyone: the index, and one per tool. */
    Guides: {},
    Guide: { slug: Schema.String },
    /** The product docs, open to anyone: the index, and one page per topic. */
    Docs: {},
    Doc: { slug: Schema.String },
    NotFound: { path: Schema.String },
});
export type AppRoute = typeof AppRoute.Type;

export const homeRouter = pipe(root, mapTo(AppRoute.Home));
export const landingRouter = pipe(literal("home"), mapTo(AppRoute.Landing));
export const signInRouter = pipe(literal("signin"), mapTo(AppRoute.SignIn));
export const signUpRouter = pipe(literal("signup"), mapTo(AppRoute.SignUp));
export const forgotPasswordRouter = pipe(
    literal("forgot-password"),
    mapTo(AppRoute.ForgotPassword),
);
export const resetPasswordRouter = pipe(literal("reset-password"), mapTo(AppRoute.ResetPassword));
export const monitorRouter = pipe(
    literal("monitors"),
    slash(string("id")),
    mapTo(AppRoute.Monitor),
);
export const notificationsRouter = pipe(literal("notifications"), mapTo(AppRoute.Notifications));
export const statusPagesRouter = pipe(literal("status-pages"), mapTo(AppRoute.StatusPages));
export const statusPageRouter = pipe(
    literal("status-pages"),
    slash(string("id")),
    mapTo(AppRoute.StatusPage),
);
export const maintenanceRouter = pipe(literal("maintenance"), mapTo(AppRoute.Maintenance));
export const teamRouter = pipe(literal("team"), mapTo(AppRoute.Team));
export const settingsRouter = pipe(
    literal("settings"),
    slash(string("tab")),
    mapTo(AppRoute.Settings),
);
export const inviteRouter = pipe(literal("invite"), slash(string("id")), mapTo(AppRoute.Invite));
export const oauthConsentRouter = pipe(
    literal("oauth"),
    slash(literal("consent")),
    mapTo(AppRoute.OAuthConsent),
);
export const statusRouter = pipe(literal("status"), slash(string("slug")), mapTo(AppRoute.Status));
export const demoRouter = pipe(literal("demo"), mapTo(AppRoute.Demo));
export const importRouter = pipe(literal("import"), mapTo(AppRoute.Import));
export const guideRouter = pipe(literal("guides"), slash(string("slug")), mapTo(AppRoute.Guide));
export const guidesRouter = pipe(literal("guides"), mapTo(AppRoute.Guides));
export const docRouter = pipe(literal("docs"), slash(string("slug")), mapTo(AppRoute.Doc));
export const docsRouter = pipe(literal("docs"), mapTo(AppRoute.Docs));

export const urlToRoute = parseUrlWithFallback(
    oneOf(
        homeRouter,
        landingRouter,
        signInRouter,
        signUpRouter,
        forgotPasswordRouter,
        resetPasswordRouter,
        monitorRouter,
        notificationsRouter,
        statusPageRouter,
        statusPagesRouter,
        maintenanceRouter,
        teamRouter,
        settingsRouter,
        inviteRouter,
        oauthConsentRouter,
        statusRouter,
        demoRouter,
        importRouter,
        guideRouter,
        guidesRouter,
        docRouter,
        docsRouter,
    ),
    AppRoute.NotFound,
);

/** Routes that need an account. A signed-out visitor who lands on one is asked to sign in. */
export const needsAccount = (route: AppRoute): boolean =>
    route._tag === "Monitor" ||
    route._tag === "Notifications" ||
    route._tag === "StatusPages" ||
    route._tag === "StatusPage" ||
    route._tag === "Maintenance" ||
    route._tag === "Import" ||
    route._tag === "Team" ||
    route._tag === "OAuthConsent" ||
    route._tag === "Settings";

/** The tabs of the settings dialog. An organization tab joins this list later. */
export const SETTINGS_TABS = ["profile", "team", "security", "api-keys", "mail"] as const;
export type SettingsTab = (typeof SETTINGS_TABS)[number];

/** The tab a settings route names; an unknown one shows the first. */
export const settingsTab = (route: AppRoute): SettingsTab =>
    (route._tag === "Settings" && SETTINGS_TABS.find((t) => t === route.tab)) || "profile";
