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
import type { Url } from "foldkit/url";

export const AppRoute = defineRouteUnion({
    Home: {},
    Landing: {},
    SignIn: {},
    SignUp: {},
    Setup: {},
    ForgotPassword: {},
    ResetPassword: {},
    Monitor: { id: Schema.String },
    Notifications: {},
    StatusPages: {},
    StatusPage: { id: Schema.String },
    Maintenance: {},
    Settings: { tab: Schema.String },
    Invite: { id: Schema.String },
    OAuthConsent: {},
    Status: { slug: Schema.String },
    Demo: {},
    Changelog: {},
    Preview: {},
    Import: {},
    Guides: {},
    Guide: { slug: Schema.String },
    Docs: {},
    Doc: { slug: Schema.String },
    NotFound: { path: Schema.String },
});
export type AppRoute = typeof AppRoute.Type;

export const homeRouter = pipe(root, mapTo(AppRoute.Home));
export const landingRouter = pipe(literal("home"), mapTo(AppRoute.Landing));
export const signInRouter = pipe(literal("signin"), mapTo(AppRoute.SignIn));
export const signUpRouter = pipe(literal("signup"), mapTo(AppRoute.SignUp));
export const setupRouter = pipe(literal("setup"), mapTo(AppRoute.Setup));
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
export const previewRouter = pipe(literal("preview"), mapTo(AppRoute.Preview));
export const demoRouter = pipe(literal("demo"), mapTo(AppRoute.Demo));
export const changelogRouter = pipe(literal("changelog"), mapTo(AppRoute.Changelog));
export const importRouter = pipe(literal("import"), mapTo(AppRoute.Import));
export const guideRouter = pipe(literal("guides"), slash(string("slug")), mapTo(AppRoute.Guide));
export const guidesRouter = pipe(literal("guides"), mapTo(AppRoute.Guides));
export const docRouter = pipe(literal("docs"), slash(string("slug")), mapTo(AppRoute.Doc));
export const docsRouter = pipe(literal("docs"), mapTo(AppRoute.Docs));

const parseRoute = parseUrlWithFallback(
    oneOf(
        homeRouter,
        landingRouter,
        signInRouter,
        signUpRouter,
        setupRouter,
        forgotPasswordRouter,
        resetPasswordRouter,
        monitorRouter,
        notificationsRouter,
        statusPageRouter,
        statusPagesRouter,
        maintenanceRouter,
        settingsRouter,
        inviteRouter,
        oauthConsentRouter,
        statusRouter,
        demoRouter,
        changelogRouter,
        previewRouter,
        importRouter,
        guideRouter,
        guidesRouter,
        docRouter,
        docsRouter,
    ),
    AppRoute.NotFound,
);

/** Short addresses that open a tab of the settings. */
const SHORT: Readonly<Record<string, string>> = {
    "/team": settingsRouter({ tab: "team" }),
    "/settings": settingsRouter({ tab: "profile" }),
};

export const urlToRoute = (url: Url): AppRoute =>
    parseRoute({
        ...url,
        pathname: SHORT[url.pathname.replace(/\/$/, "")] ?? url.pathname,
    });

/** Where to go back to after signing in, for a page that a signed-out person cannot use. */
export const placeOf = (route: AppRoute): string | null => {
    switch (route._tag) {
        case "Monitor":
            return monitorRouter({ id: route.id });
        case "Notifications":
            return notificationsRouter();
        case "StatusPages":
            return statusPagesRouter();
        case "StatusPage":
            return statusPageRouter({ id: route.id });
        case "Maintenance":
            return maintenanceRouter();
        case "Import":
            return importRouter();
        case "Settings":
            return settingsRouter({ tab: route.tab });
        case "Invite":
            return inviteRouter({ id: route.id });
        default:
            return null;
    }
};

export const needsAccount = (route: AppRoute): boolean =>
    route._tag === "Monitor" ||
    route._tag === "Notifications" ||
    route._tag === "StatusPages" ||
    route._tag === "StatusPage" ||
    route._tag === "Maintenance" ||
    route._tag === "Import" ||
    route._tag === "OAuthConsent" ||
    route._tag === "Settings";

export const SETTINGS_TABS = [
    "profile",
    "team",
    "security",
    "api-keys",
    "locations",
    "mail",
] as const;
export type SettingsTab = (typeof SETTINGS_TABS)[number];

export const settingsTab = (route: AppRoute): SettingsTab =>
    (route._tag === "Settings" && SETTINGS_TABS.find((t) => t === route.tab)) || "profile";
