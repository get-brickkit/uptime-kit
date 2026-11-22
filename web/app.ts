import { Schema, Stream } from "effect";
import { Runtime, Subscription } from "foldkit";
import type { Document } from "foldkit/html";
import { LoadInstance, LoadPublic, LoadSession, Navigate, readCollapsed } from "./commands";
import { docBySlug } from "./docs";
import { guideBySlug } from "./guides";
import { Message, Model, SESSION } from "./model";
import { AppRoute, urlToRoute } from "./route";
import { emptyModel, screenOf, update } from "./update";
import { maintenance, notifications, statusPageEditor, statusPages } from "./view/admin";
import { home, monitor } from "./view/dashboard";
import { settingsPage } from "./view/settings";
import { builtWith } from "./view/built-with";
import { DEPLOY_PREFIX, SELF_HOST_SLUG, guide, guideIndex } from "./view/guides";
import { deployBySlug } from "./deploy";
import { doc, docsIndex } from "./view/docs";
import { importPage } from "./view/import";
import {
    forgotPassword,
    landing,
    loading,
    notFound,
    resetPassword,
    signIn,
    signUp,
} from "./view/site";
import { oauthConsent } from "./view/oauth";
import { statusDemo, statusPage } from "./view/status";
import { invite } from "./view/team";
import type { H } from "./view/ui";

export { Model, Message, update, emptyModel, screenOf, AppRoute, SESSION };
export type { Model as ModelType };

// INIT

export const init: Runtime.RoutingApplicationInit<Model, Message> = (url) => {
    const route = urlToRoute(url);
    const model = emptyModel(route, Date.now(), readCollapsed());
    // A public status page needs no account, so it does not wait for one.
    return route._tag === "Status"
        ? { model, commands: [LoadPublic({ slug: route.slug })] }
        : { model, commands: [LoadSession(), LoadInstance()] };
};

// SUBSCRIPTIONS: one clock, which refreshes what is on screen. A public page refreshes more slowly than a dashboard.

export const refreshEvery = (model: Model): number =>
    model.route._tag === "Status" ? 30_000 : model.session === SESSION.SignedIn ? 10_000 : 0;

export const subscriptions = Subscription.make<Model, Message>()((entry) => ({
    refresh: entry(
        { everyMs: Schema.Number },
        {
            modelToDependencies: (model) => ({ everyMs: refreshEvery(model) }),
            dependenciesToStream: ({ everyMs }) =>
                everyMs === 0
                    ? Stream.empty
                    : Stream.tick(everyMs).pipe(
                          Stream.map(() => Message.Ticked({ now: Date.now() })),
                      ),
        },
    ),
}));

// VIEW

/** Each screen's name in the tab. Typed against every screen, so a new one cannot be left without. Null: just "Uptime Kit". */
const TITLES: Record<ReturnType<typeof screenOf>, string | null> = {
    loading: null,
    signIn: "Sign in",
    Landing: null,
    Status: null,
    Demo: "Sample status page",
    NotFound: "Page not found",
    Home: "Monitors",
    Monitor: "Monitor",
    Notifications: "Notifications",
    StatusPages: "Status pages",
    StatusPage: "Status page",
    Maintenance: "Maintenance",
    Import: "Import",
    Guides: "Switch to Uptime Kit",
    Guide: "Migration guide",
    Docs: "Docs",
    Doc: "Docs",
    Team: "Settings",
    Settings: "Settings",
    Invite: "Invitation",
    OAuthConsent: "Allow access",
    SignIn: "Sign in",
    SignUp: "Create account",
    ForgotPassword: "Reset password",
    ResetPassword: "New password",
};

export const view = (model: Model, h: H): Document => {
    const screen = screenOf(model);
    const down = model.monitors.some((m) => m.state === "down" && !m.paused && !m.maintenance);
    const guideName =
        model.route._tag === "Guide" ? guideBySlug(model.route.slug)?.name : undefined;
    const deployName =
        model.route._tag === "Guide" && model.route.slug.startsWith(DEPLOY_PREFIX)
            ? deployBySlug(model.route.slug.slice(DEPLOY_PREFIX.length))?.title
            : undefined;
    const docTitle = model.route._tag === "Doc" ? docBySlug(model.route.slug)?.title : undefined;
    const title =
        screen === "Status"
            ? (model.publicPage?.title ?? "Status")
            : screen === "Doc" && docTitle
              ? `${docTitle} · Uptime Kit Docs`
              : screen === "Guide" &&
                  model.route._tag === "Guide" &&
                  model.route.slug === SELF_HOST_SLUG
                ? "Self-host Uptime Kit · Uptime Kit"
                : screen === "Guide" && deployName
                  ? `${deployName} · Uptime Kit`
                  : screen === "Guide" && guideName
                    ? `Switch from ${guideName} · Uptime Kit`
                    : screen === "Landing" ||
                        (screen === "Home" && model.session !== SESSION.SignedIn)
                      ? "Uptime Kit: know when your site is down"
                      : `${down ? "(!) " : ""}${TITLES[screen] === null ? "Uptime Kit" : `${TITLES[screen]} · Uptime Kit`}`;
    return {
        title,
        body: h.div(
            [],
            [
                h.a([h.Href("#main"), h.Class("skip")], ["Skip to content"]),
                body(model, h, screen),
                // On the public pages only: the signed-in app has its own chrome.
                ...(screen === "Landing" ||
                screen === "Guide" ||
                screen === "Guides" ||
                screen === "Docs" ||
                screen === "Doc" ||
                screen === "Status" ||
                screen === "Demo" ||
                (screen === "Home" && model.session !== SESSION.SignedIn)
                    ? [builtWith(h)]
                    : []),
            ],
        ),
    };
};

function body(model: Model, h: H, screen: ReturnType<typeof screenOf>) {
    switch (screen) {
        case "loading":
            return loading(h);
        case "signIn":
            return signIn(h, model, "Sign in to see this page.");
        case "SignIn":
            return signIn(h, model);
        case "SignUp":
            return signUp(h, model);
        case "ForgotPassword":
            return forgotPassword(h, model);
        case "ResetPassword":
            return resetPassword(h, model);
        case "Status":
            return statusPage(h, model);
        case "Demo":
            return statusDemo(h, model);
        case "Notifications":
            return notifications(h, model);
        case "StatusPages":
            return statusPages(h, model);
        case "StatusPage":
            return model.route._tag === "StatusPage"
                ? statusPageEditor(h, model, model.route.id)
                : home(h, model);
        case "Maintenance":
            return maintenance(h, model);
        case "Import":
            return importPage(h, model);
        case "Guides":
            return guideIndex(h, model);
        case "Guide":
            return model.route._tag === "Guide"
                ? guide(h, model, model.route.slug)
                : home(h, model);
        case "Docs":
            return docsIndex(h, model);
        case "Doc":
            return model.route._tag === "Doc" ? doc(h, model, model.route.slug) : home(h, model);
        case "Team":
            // The old address: it redirects to Settings > Team.
            return home(h, model);
        case "Settings":
            return settingsPage(h, model);
        case "Invite":
            return model.route._tag === "Invite"
                ? invite(h, model, model.route.id)
                : home(h, model);
        case "OAuthConsent":
            return oauthConsent(h, model);
        case "Monitor":
            return model.route._tag === "Monitor"
                ? monitor(h, model, model.route.id)
                : home(h, model);
        case "NotFound":
            return notFound(h, model.route._tag === "NotFound" ? model.route.path : "");
        case "Landing":
            return landing(h, model);
        case "Home":
            return model.session === SESSION.Loading
                ? loading(h)
                : model.session === SESSION.SignedIn
                  ? home(h, model)
                  : landing(h, model);
    }
}

export { Navigate };
