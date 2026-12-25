import { describe, expect, it } from "bun:test";
import { Option } from "effect";
import { Html } from "foldkit";
import { Message, SESSION, emptyModel, init, screenOf, update, type ModelType } from "../web/app";
import { describe as explain } from "../web/commands";
import { AppRoute, settingsTab, urlToRoute } from "../web/route";
import {
    bucketOf,
    chartGeometry,
    dateTime,
    formatPct,
    isLocalUrl,
    stats,
    statusOf,
    summarize,
    toLocalInput,
    fromLocalInput,
} from "../web/domain";
import {
    channelPayload,
    monitorPayload,
    windowPayload,
    settingsFields,
    smtpPayload,
} from "../web/forms";
import { badgeInvitation, badgeSnippets, certNote } from "../web/domain";
import { pageSettingsPayload } from "../web/forms";
import { DEFAULT_LOOK } from "../web/shared/designs";
import { heartbeatBar, responseChart } from "../web/view/ui";
import { home, monitor as monitorPage } from "../web/view/dashboard";
import type { MonitorView, StatusPage } from "../web/schemas";

const monitor = (id: string, extra: Partial<MonitorView> = {}): MonitorView => ({
    id,
    name: id,
    type: "http",
    target: `https://${id}.test/`,
    host: "",
    port: 0,
    intervalSec: 60,
    timeoutMs: 10_000,
    acceptedStatus: "200-399",
    method: "GET",
    headerNames: [],
    body: "",
    ignoreTls: false,
    followRedirects: true,
    invert: false,
    maxResponseMs: 0,
    jsonPath: "",
    jsonOp: "==",
    jsonExpected: "",
    dnsType: "A",
    dnsServer: "",
    pushToken: "",
    badgeToken: "",
    retryIntervalSec: 0,
    resendMinutes: 0,
    description: "",
    tags: [],
    group: "",
    keyword: "",
    keywordMode: "include",
    certWarnDays: 14,
    matchers: "",
    alertExpiryHours: 24,
    components: [],
    degradedIsDown: false,
    alertLastCallAt: null,
    channelIds: [],
    locationIds: [],
    locationRule: "most",
    unchecked: false,
    undecided: false,
    broken: [],
    paused: false,
    state: "up",
    failures: 0,
    retries: 1,
    maintenance: false,
    downSince: null,
    last: { ok: true, status: 200, latencyMs: 120, certDaysLeft: null, error: null, at: 1000 },
    heartbeats: [],
    uptime24h: 100,
    uptime30d: 100,
    avgLatencyMs: 120,
    ...extra,
});

const signedIn = (extra: Partial<ModelType> = {}): ModelType => ({
    ...emptyModel(AppRoute.Home(), 5000),
    session: SESSION.SignedIn,
    user: { id: "u1", email: "ada@example.com", name: "ada" },
    ...extra,
});
const names = (r: { commands?: readonly { name: string }[] }) =>
    r.commands?.map((c) => c.name) ?? [];
const url = (pathname: string) => ({
    protocol: "http:",
    host: "localhost",
    port: Option.none(),
    pathname,
    search: Option.none(),
    hash: Option.none(),
});

const instance = {
    edition: "cloud",
    signUpOpen: true,
    setupNeeded: false,
    appUrl: "https://app.test",
    domainSlug: null,
    passwordSignIn: true,
    providers: [],
};
describe("a visitor who tries too often", () => {
    it("reads how many minutes to wait, in plain words", () => {
        const limited = (retryAfterSeconds: number) =>
            explain({
                cause: {
                    name: "ActionExecutionError",
                    code: "RATE_LIMITED",
                    status: 429,
                    message: `Too many calls to 'subscribe'; retry in ${retryAfterSeconds} s`,
                    details: { retryAfterSeconds },
                },
            }).error;
        expect(limited(597)).toBe("Too many tries. Try again in 10 minutes.");
        expect(limited(12)).toBe("Too many tries. Try again in 1 minute.");
    });
});

describe("routes and the first screen", () => {
    it("parses the app's addresses, and the public status page by slug", () => {
        expect(urlToRoute(url("/"))._tag).toBe("Home");
        expect(urlToRoute(url("/signin"))._tag).toBe("SignIn");
        expect(urlToRoute(url("/monitors/abc"))).toMatchObject({ _tag: "Monitor", id: "abc" });
        expect(urlToRoute(url("/status/acme"))).toMatchObject({ _tag: "Status", slug: "acme" });
        expect(urlToRoute(url("/nope/at/all"))).toMatchObject({
            _tag: "NotFound",
            path: "/nope/at/all",
        });
    });

    it("starts by looking up the session, except on a public status page, which needs no account", () => {
        const start = init(url("/"));
        expect(names(start)).toEqual(["LoadSession", "LoadInstance"]);
        expect(start.model.session).toBe(SESSION.Loading);
        const status = init(url("/status/acme"));
        expect(names(status)).toEqual(["LoadPublic"]);
        expect(status.model.publicState).toBe("loading");
    });

    it("shows the landing page to a signed-out visitor, the dashboard to a signed-in one, and asks for sign-in on a private route", () => {
        const out = {
            ...emptyModel(AppRoute.Home(), 0),
            session: SESSION.SignedOut,
            instance: {
                edition: "cloud",
                signUpOpen: true,
                setupNeeded: false,
                appUrl: "https://app.test",
                domainSlug: null,
                passwordSignIn: true,
                providers: [],
            },
        };
        expect(screenOf(out)).toBe("Home");
        expect(screenOf({ ...out, route: AppRoute.Notifications() })).toBe("signIn");
        expect(screenOf({ ...out, route: AppRoute.Status({ slug: "x" }) })).toBe("Status");
        expect(screenOf({ ...emptyModel(AppRoute.Monitor({ id: "m" }), 0) })).toBe("loading");
        expect(screenOf(signedIn({ route: AppRoute.Notifications() }))).toBe("Notifications");
    });

    it("opens a self-hosted server on sign-in, and waits for the edition before showing either", () => {
        const out = { ...emptyModel(AppRoute.Home(), 0), session: SESSION.SignedOut };
        expect(screenOf(out)).toBe("loading");
        expect(screenOf({ ...out, errors: { instance: "down" } })).toBe("Home");
        const selfHosted = {
            ...out,
            instance: {
                edition: "self-hosted",
                signUpOpen: false,
                setupNeeded: false,
                appUrl: "https://app.test",
                domainSlug: null,
                passwordSignIn: true,
                providers: [],
            },
        };
        expect(screenOf(selfHosted)).toBe("SignIn");
        expect(screenOf({ ...selfHosted, session: SESSION.SignedIn })).toBe("Home");
    });
});

describe("custom domains", () => {
    it("shows the domain's status page at the root of a custom domain", () => {
        const model = { ...emptyModel(AppRoute.Home(), 0), session: SESSION.SignedOut };
        const out = update(
            model,
            Message.LoadedInstance({
                instance: {
                    edition: "cloud",
                    signUpOpen: true,
                    setupNeeded: false,
                    appUrl: "https://app.test",
                    domainSlug: "acme",
                    passwordSignIn: true,
                    providers: [],
                },
            }),
        );
        expect(out.model.route).toMatchObject({ _tag: "Status", slug: "acme" });
        expect(names(out)).toEqual(["LoadPublic"]);
        expect(screenOf(out.model)).toBe("Status");
    });

    it("shows the landing page at /home even when signed in, but not on a self-hosted server", () => {
        const route = urlToRoute(url("/home"));
        expect(route._tag).toBe("Landing");
        const instance = (edition: "cloud" | "self-hosted") => ({
            edition,
            signUpOpen: true,
            setupNeeded: false,
            appUrl: "http://localhost",
            domainSlug: null,
            passwordSignIn: true,
            providers: [],
        });
        expect(screenOf(signedIn({ route, instance: instance("cloud") }))).toBe("Landing");
        expect(screenOf(signedIn({ route, instance: instance("self-hosted") }))).toBe("Home");
    });

    it("asks before signing out, and signs out only once confirmed", () => {
        const asked = update(
            signedIn(),
            Message.ClickedAskDelete({ kind: "signout", id: "", name: "" }),
        );
        expect(names(asked)).toEqual([]);
        expect(asked.model.confirm).toMatchObject({ kind: "signout" });
        expect(names(update(asked.model, Message.ClickedCancelConfirm()))).toEqual([]);
        const done = update(asked.model, Message.ConfirmedDelete());
        expect(names(done)).toEqual(["SignOut"]);
        expect(done.model.confirm).toBeNull();
    });

    it("loads server paths like the RSS feed for real instead of routing them in the app", () => {
        const click = (pathname: string) =>
            names(
                update(
                    signedIn(),
                    Message.ClickedLink({
                        request: {
                            _tag: "Internal",
                            url: {
                                protocol: "http:",
                                host: "localhost",
                                port: Option.none(),
                                pathname,
                                search: Option.none(),
                                hash: Option.none(),
                            },
                        },
                    }),
                ),
            );
        expect(click("/status/acme/rss")).toEqual(["LoadHref"]);
        expect(click("/badge/abc/status.svg")).toEqual(["LoadHref"]);
        expect(click("/status/acme")).toEqual(["Navigate"]);
        expect(click("/status-pages/p1")).toEqual(["Navigate"]);
    });

    it("saves the domain through one mutation and reloads the pages once verified", () => {
        const model = signedIn({ fields: { "domain.p1": " status.acme.com " } });
        const saved = update(model, Message.SubmittedDomain({ pageId: "p1" }));
        expect(names(saved)).toEqual(["RunMutation"]);
        expect(names(update(model, Message.ClickedVerifyDomain({ pageId: "p1" })))).toEqual([
            "VerifyDomain",
        ]);
        const missed = update(
            model,
            Message.VerifiedDomain({ pageId: "p1", verified: false, error: "No record" }),
        );
        expect(missed.model.tests["domain:p1"]).toBe("No record");
        expect(names(missed)).toEqual([]);
        expect(
            names(
                update(
                    model,
                    Message.VerifiedDomain({ pageId: "p1", verified: true, error: null }),
                ),
            ),
        ).toEqual(["LoadAdmin"]);
    });
});

describe("mail settings", () => {
    const stored = { host: "smtp.test", port: 465, secure: true, user: "u", from: "a@b.test" };

    it("keeps the stored values and password when nothing is typed", () => {
        expect(smtpPayload({}, stored)).toEqual({
            ok: true,
            value: { host: "smtp.test", port: 465, secure: true, user: "u", from: "a@b.test" },
        });
    });

    it("sends a typed password and checks the required fields", () => {
        const built = smtpPayload({ "smtp.password": "pw", "smtp.secure": "starttls" }, stored);
        expect(built).toMatchObject({ ok: true, value: { password: "pw", secure: false } });
        expect(smtpPayload({}, null).ok).toBe(false);
        expect(
            smtpPayload({ "smtp.host": "h", "smtp.from": "a@b.test", "smtp.port": "0" }, null),
        ).toMatchObject({ ok: false });
    });

    it("loads the settings on the Mail tab for an admin, and saves through one mutation", () => {
        const model = signedIn({ route: AppRoute.Settings({ tab: "mail" }) });
        const loaded = update(
            model,
            Message.LoadedWorkspace({
                workspace: {
                    userId: "u",
                    org: { id: "o", name: "O" },
                    role: "owner",
                    orgs: [],
                    mail: true,
                },
            }),
        );
        expect(names(loaded)).toContain("LoadSmtp");
        const member = update(
            model,
            Message.LoadedWorkspace({
                workspace: {
                    userId: "u",
                    org: { id: "o", name: "O" },
                    role: "member",
                    orgs: [],
                    mail: true,
                },
            }),
        );
        expect(names(member)).not.toContain("LoadSmtp");
        const saved = update(
            { ...model, smtp: { ...stored, hasPassword: false, updatedAt: null } },
            Message.SubmittedSmtp(),
        );
        expect(names(saved)).toEqual(["RunMutation"]);
        expect(saved.model.busy).toContain("form:smtp");
    });
});

describe("account recovery and passkeys", () => {
    it("asks for an email before sending a reset link, and confirms without saying whether the account exists", () => {
        const out = { ...emptyModel(AppRoute.ForgotPassword(), 0), session: SESSION.SignedOut };
        expect(update(out, Message.SubmittedForgotPassword()).model.errors["form:forgot"]).toBe(
            "Enter your email",
        );
        const asked = update(
            { ...out, fields: { "forgot.email": " ada@example.com " } },
            Message.SubmittedForgotPassword(),
        );
        expect(names(asked)).toEqual(["RequestPasswordReset"]);
        const sent = update(asked.model, Message.SentPasswordReset()).model;
        expect(sent.busy).not.toContain("form:forgot");
        expect(sent.notice).toContain("If that address has an account");
    });

    it("refuses a short new password, and sends the visitor to sign in once it is changed", () => {
        const at = { ...emptyModel(AppRoute.ResetPassword(), 0), session: SESSION.SignedOut };
        const short = update(
            { ...at, fields: { "reset.password": "short" } },
            Message.SubmittedResetPassword(),
        );
        expect(names(short)).toEqual([]);
        const done = update(at, Message.CompletedPasswordReset());
        expect(names(done)).toEqual(["Navigate"]);
        expect(done.model.notice).toContain("Password changed");
    });

    it("starts a passkey sign-in, and reports a passkey added", () => {
        const out = { ...emptyModel(AppRoute.SignIn(), 0), session: SESSION.SignedOut };
        expect(names(update(out, Message.ClickedPasskeySignIn()))).toEqual(["SignInWithPasskey"]);
        const adding = update(signedIn(), Message.ClickedAddPasskey());
        expect(names(adding)).toEqual(["AddPasskey"]);
        const added = update(adding.model, Message.CompletedAddPasskey()).model;
        expect(added.busy).not.toContain("passkey");
        expect(added.done.passkey).toContain("Passkey added");
    });
});

describe("landing demo", () => {
    it("takes the example monitor down, then brings it back", () => {
        const idle = emptyModel(AppRoute.Home(), 0);
        expect(idle.demo).toBe("idle");
        const down = update(idle, Message.ClickedDemo()).model;
        expect(down.demo).toBe("down");
        expect(update(down, Message.ClickedDemo()).model.demo).toBe("recovered");
    });
});

describe("session", () => {
    it("loads the account's data once a session is found, and clears it when there is none", () => {
        const user = { id: "u1", email: "ada@example.com", name: "ada" };
        const found = update(emptyModel(AppRoute.Home(), 0), Message.LoadedSession({ user }));
        expect(found.model).toMatchObject({ session: SESSION.SignedIn, user });
        expect(names(found)).toEqual(["LoadWorkspace", "LoadMonitors", "LoadAdmin"]);
        const none = update(
            signedIn({ monitors: [monitor("a")] }),
            Message.LoadedSession({ user: null }),
        );
        expect(none.model).toMatchObject({ session: SESSION.SignedOut, user: null, monitors: [] });
    });

    it("sends a signed-in visitor away from the sign-in page, and loads the detail of the monitor in the address", () => {
        const m = signedIn();
        expect(names(update(m, Message.ChangedUrl({ url: url("/signin") })))).toEqual(["Navigate"]);
        const detail = update(m, Message.ChangedUrl({ url: url("/monitors/abc") }));
        expect(names(detail)).toEqual(["LoadDetail"]);
        expect(detail.commands![0]!.args).toEqual({ id: "abc" });
        const pub = update(
            emptyModel(AppRoute.Home(), 0),
            Message.ChangedUrl({ url: url("/status/acme") }),
        );
        expect(pub.model).toMatchObject({
            publicState: "loading",
            route: { _tag: "Status", slug: "acme" },
        });
        expect(names(pub)).toEqual(["LoadPublic"]);
    });

    it("answers a bad sign-in form in place, and runs the Command for a good one", () => {
        const m = emptyModel(AppRoute.SignIn(), 0);
        const bad = update(m, Message.SubmittedSignIn());
        expect(bad.commands).toBeUndefined();
        expect(bad.model.errors["form:signin"]).toBe("Enter your email and password");
        const filled = {
            ...m,
            fields: { "signin.email": " ada@example.com ", "signin.password": "hunter2hunter2" },
        };
        const good = update(filled, Message.SubmittedSignIn());
        expect(names(good)).toEqual(["SignIn"]);
        expect(good.commands![0]!.args).toEqual({
            email: "ada@example.com",
            password: "hunter2hunter2",
        });
        expect(good.model.busy).toEqual(["form:signin"]);
    });

    it("checks a sign-up form: a real email and a password of eight characters", () => {
        const m = emptyModel(AppRoute.SignUp(), 0);
        const short = update(
            { ...m, fields: { "signup.email": "a@b.co", "signup.password": "short" } },
            Message.SubmittedSignUp(),
        );
        expect(short.model.errors["form:signup"]).toMatch(/8 characters/);
        const ok = update(
            {
                ...m,
                fields: { "signup.email": "ada@example.com", "signup.password": "longenough1" },
            },
            Message.SubmittedSignUp(),
        );
        expect(ok.commands![0]!.args).toEqual({
            name: "ada",
            email: "ada@example.com",
            password: "longenough1",
        });
    });

    it("signs out to the landing page and forgets the account's data", () => {
        const done = update(
            signedIn({ monitors: [monitor("a")], monitorsLoaded: true }),
            Message.CompletedSignOut(),
        );
        expect(done.model).toMatchObject({
            session: SESSION.SignedOut,
            user: null,
            monitors: [],
            monitorsLoaded: false,
            route: { _tag: "Home" },
        });
    });

    it("treats an unauthorized answer as a lost session", () => {
        const lost = update(
            signedIn({ monitors: [monitor("a")] }),
            Message.FailedRequest({
                scope: "overview",
                error: "Access denied",
                unauthorized: true,
            }),
        );
        expect(lost.model).toMatchObject({ session: SESSION.SignedOut, monitors: [] });
    });
});

describe("failed requests", () => {
    it("shows the landing page, not an endless spinner, when the server cannot be reached", () => {
        let m = init(url("/")).model;
        for (const scope of ["instance", "session"])
            m = update(
                m,
                Message.FailedRequest({ scope, error: "Bad Gateway", unauthorized: false }),
            ).model;
        expect(m.session).toBe(SESSION.SignedOut);
        expect(screenOf(m)).toBe("Home");
    });

    it("marks only the request that failed: one check failing leaves the others checking", () => {
        let m = signedIn({ monitors: [monitor("a"), monitor("b")], monitorsLoaded: true });
        m = update(m, Message.ClickedCheck({ id: "a" })).model;
        m = update(m, Message.ClickedCheck({ id: "b" })).model;
        expect(m.busy).toEqual(["check:a", "check:b"]);
        const failed = update(
            m,
            Message.FailedRequest({
                scope: "check:a",
                error: "The probe timed out",
                unauthorized: false,
            }),
        );
        expect(failed.model.busy).toEqual(["check:b"]);
        expect(failed.model.errors).toEqual({ "check:a": "The probe timed out" });
        expect(failed.model.monitors.map((x) => x.id)).toEqual(["a", "b"]);
        const done = update(failed.model, Message.SucceededCheck({ id: "b" }));
        expect(done.model.busy).toEqual([]);
        expect(names(done)).toEqual(["LoadMonitors"]);
    });

    it("does not turn a failed refresh into 'never checked' or an empty list", () => {
        const fresh = update(
            signedIn(),
            Message.FailedRequest({
                scope: "overview",
                error: "Network error",
                unauthorized: false,
            }),
        );
        expect(fresh.model.monitorsLoaded).toBe(false);
        expect(fresh.model.errors.overview).toBe("Network error");
        const loaded = signedIn({ monitors: [monitor("a")], monitorsLoaded: true });
        const stale = update(
            loaded,
            Message.FailedRequest({
                scope: "overview",
                error: "Network error",
                unauthorized: false,
            }),
        );
        expect(stale.model).toMatchObject({ monitorsLoaded: true, monitors: [{ id: "a" }] });
        expect(stale.model.errors.overview).toBe("Network error");
        const back = update(stale.model, Message.LoadedMonitors({ monitors: [monitor("a")] }));
        expect(back.model.errors.overview).toBeUndefined();
    });

    it("draws as many checks as the bar has places, the newest ones", () => {
        const heartbeats = Array.from({ length: 50 }, (_, i) => ({
            ok: i >= 20,
            latencyMs: 100,
            at: i * 1000,
            maintenance: false,
        }));
        const h = Html.inertHtml as never;
        const drawn = (slots?: number): any => heartbeatBar(h, monitor("a", { heartbeats }), slots);
        expect(drawn(30).children).toHaveLength(30);
        expect(JSON.stringify(drawn(30).data)).toContain("Last 30 checks: 30 up, 0 down");
        expect(drawn().children).toHaveLength(50);
    });

    it("shows a public page that failed to refresh as it was, and a missing one as missing", () => {
        const page = {
            title: "t",
            description: "",
            logoUrl: "",
            footer: "",
            customCss: "",
            theme: "auto",
            look: DEFAULT_LOOK,
            locked: false,
            subscribe: false,
            overall: "operational",
            groups: [],
            incidents: [],
            maintenance: [],
            posts: [],
        };
        const ready = update(
            emptyModel(AppRoute.Status({ slug: "x" }), 0),
            Message.LoadedPublic({ page }),
        );
        expect(ready.model.publicState).toBe("ready");
        expect(
            update(ready.model, Message.FailedPublic({ notFound: false })).model.publicState,
        ).toBe("ready");
        expect(
            update(
                emptyModel(AppRoute.Status({ slug: "x" }), 0),
                Message.FailedPublic({ notFound: true }),
            ).model.publicState,
        ).toBe("notFound");
    });
});

describe("a session that ended", () => {
    const refused = (scope: string, change?: boolean) =>
        Message.FailedRequest({ scope, error: "Unauthorized", unauthorized: true, change });
    const said = (m: ModelType) => m.errors["form:signin"];

    it("says on the sign-in page that a change was not saved", () => {
        const m = signedIn({ route: AppRoute.Notifications(), busy: ["form:settings"], instance });
        const out = update(m, refused("form:settings", true));
        expect(out.model.session).toBe(SESSION.SignedOut);
        expect(screenOf(out.model)).toBe("signIn");
        expect(names(out)).toEqual([]);
        expect(said(out.model)).toContain("your last change was not saved");
        expect(said(update(m, refused("overview")).model)).toBeUndefined();

        const back = update(
            out.model,
            Message.SucceededAuth({ user: { id: "u1", email: "ada@example.com", name: "ada" } }),
        );
        expect(said(back.model)).toBeUndefined();
    });

    it("says it whichever request finds out first", () => {
        for (const order of [
            [refused("overview"), refused("form:settings", true)],
            [refused("form:settings", true), refused("overview")],
        ]) {
            const m = order.reduce((at, message) => update(at, message).model, signedIn());
            expect(said(m)).toContain("not saved");
        }
    });

    it("tells an ended session from the other refusals of the sign-in library", () => {
        const answered = (status: number, code: string) =>
            explain({ cause: Object.assign(new Error("No"), { status, code }) });
        expect(answered(401, "UNAUTHORIZED").unauthorized).toBe(true);
        expect(answered(401, "YOU_ARE_NOT_ALLOWED_TO_DELETE_THIS_MEMBER")).toEqual({
            error: "No",
            unauthorized: false,
        });
        expect(answered(401, "INVALID_EMAIL_OR_PASSWORD").unauthorized).toBe(false);
    });

    it("goes to the sign-in page from an address that would show the landing page", () => {
        const at = (edition: "cloud" | "self-hosted") =>
            update(
                signedIn({ instance: { edition } as ModelType["instance"] }),
                refused("form:monitor", true),
            ).commands?.map((c) => c.args);
        expect(at("cloud")).toEqual([{ href: "/signin" }]);
        expect(at("self-hosted")).toEqual([]);
    });
});

describe("a form opened right after a save", () => {
    const answer = {
        id: "a",
        name: "New name",
        type: "http",
        url: "https://a.test/new",
        headers: [{ name: "X-New", value: "" }],
        intervalSec: 300,
        channelIds: ["c1"],
        pushToken: null,
        badgeToken: null,
    };
    const m = () => signedIn({ monitors: [monitor("a"), monitor("b")], monitorsLoaded: true });
    const open = (at: ModelType, id = "a") => update(at, Message.ClickedEditMonitor({ id })).model;
    const saved = (at: ModelType, scope = "form:settings") =>
        update(at, Message.SucceededMutation({ op: "updateMonitor", scope, answer }));

    it("starts with what was saved, before the list has loaded again", () => {
        const pressed = update(open(m()), Message.SubmittedSettings({ id: "a" })).model;
        const done = saved(pressed);
        expect(done.model.editing).toBeNull();
        expect(names(done)).toContain("LoadMonitors");
        const again = open(done.model);
        expect(again.fields).toMatchObject({
            "set.name": "New name",
            "set.interval": "300",
            "set.headers": "X-New: ",
        });
        expect(again.picks["set.channels"]).toEqual(["c1"]);
        expect(again.monitors.map((x) => x.target)).toEqual([
            "https://a.test/new",
            "https://b.test/",
        ]);
    });

    it("lists the new address of each type at once", () => {
        const target = (type: MonitorView["type"], at: object) =>
            update(
                signedIn({ monitors: [monitor("a", { type, target: "old" })] }),
                Message.SucceededMutation({
                    op: "updateMonitor",
                    scope: "form:settings",
                    answer: { ...answer, type, url: "", host: "", port: 0, ...at },
                }),
            ).model.monitors[0]!.target;
        expect(target("tcp", { host: "db.test", port: 5432 })).toBe("db.test:5432");
        expect(target("ping", { host: "db.test" })).toBe("db.test");
        expect(target("push", {})).toBe("old");
        expect(target("alertmanager", {})).toBe("old");
    });

    it("lists a followed status page with its new address and components, and opens on them", () => {
        const url = "https://status.new.test/";
        const components = [{ id: "7", name: "Payouts" }];
        const done = update(
            signedIn({
                monitors: [
                    monitor("a", { type: "statuspage", target: "https://status.old.test/" }),
                ],
            }),
            Message.SucceededMutation({
                op: "updateMonitor",
                scope: "form:settings",
                answer: { ...answer, type: "statuspage", url, components, degradedIsDown: true },
            }),
        ).model;
        expect(done.monitors[0]).toMatchObject({ target: url, components, degradedIsDown: true });
        const again = open(done);
        expect(again.look?.url).toBe(url);
        expect(again.picks["set.components"]).toEqual(["7"]);
        expect(again.fields["set.degradedIsDown"]).toBe("true");
    });

    it("a second group on a status page is added to the first", () => {
        const page = { id: "p1", title: "t", groups: [] } as unknown as StatusPage;
        const first = { name: "One", monitorIds: ["a"] };
        const add = (at: ModelType, name: string) =>
            update(
                {
                    ...at,
                    fields: { "group.p1.name": name },
                    picks: { "group.p1.monitors": ["a"] },
                },
                Message.SubmittedGroup({ pageId: "p1" }),
            );
        const done = update(
            add(signedIn({ pages: [page] }), "One").model,
            Message.SucceededMutation({
                op: "updatePage",
                scope: "form:group",
                answer: { ...page, groups: [first] },
            }),
        ).model;
        expect(add(done, "Two").commands?.[0]).toMatchObject({
            args: { payload: { data: { groups: [first, { name: "Two", monitorIds: ["a"] }] } } },
        });
    });

    it("does not open while the form still saves", () => {
        const pressed = update(open(m()), Message.SubmittedSettings({ id: "a" })).model;
        const closed = update(pressed, Message.ClickedCancelEdit()).model;
        expect(open(closed).editing).toBeNull();
        expect(open(saved(closed).model).editing).toBe("a");
    });

    it("stays open, with what was typed, when a pause from before is answered", () => {
        const at = update(
            open(m(), "b"),
            Message.UpdatedField({ key: "set.name", value: "typed" }),
        ).model;
        const after = saved(at, "form:list").model;
        expect([after.editing, after.fields["set.name"]]).toEqual(["b", "typed"]);
    });
});

describe("refreshing", () => {
    it("reloads the dashboard on each tick, and the public page on its own", () => {
        expect(names(update(signedIn(), Message.Ticked({ now: 9 })))).toEqual(["LoadMonitors"]);
        expect(
            names(
                update(
                    signedIn({ route: AppRoute.Monitor({ id: "m" }) }),
                    Message.Ticked({ now: 9 }),
                ),
            ),
        ).toEqual(["LoadMonitors", "LoadDetail"]);
        expect(
            names(
                update(emptyModel(AppRoute.Status({ slug: "x" }), 0), Message.Ticked({ now: 9 })),
            ),
        ).toEqual(["LoadPublic"]);
        const out = update(
            { ...emptyModel(AppRoute.Home(), 0), session: SESSION.SignedOut },
            Message.Ticked({ now: 9 }),
        );
        expect(out.commands).toBeUndefined();
        expect(out.model.now).toBe(9);
    });
});

describe("forms", () => {
    it("toggles a checkbox in and out of its group", () => {
        let m = signedIn();
        m = update(m, Message.ToggledPick({ key: "win.monitors", value: "a" })).model;
        m = update(m, Message.ToggledPick({ key: "win.monitors", value: "b" })).model;
        expect(m.picks["win.monitors"]).toEqual(["a", "b"]);
        expect(
            update(m, Message.ToggledPick({ key: "win.monitors", value: "a" })).model.picks[
                "win.monitors"
            ],
        ).toEqual(["b"]);
    });

    describe("the address of a provider's status page", () => {
        const PAGE = {
            kind: "Instatus",
            name: "Pay",
            url: "https://status.pay.test/",
            problem: null,
            degraded: null,
            components: [
                {
                    id: "1",
                    name: "API",
                    group: "",
                    status: "Degraded performance",
                    down: "degraded" as const,
                },
                { id: "2", name: "Docs", group: "", status: "Major outage", down: "yes" as const },
            ],
        };
        const type = (m: ModelType, key: string, value: string) =>
            update(m, Message.UpdatedField({ key, value }));
        const typed = (address: string) =>
            type(
                signedIn({
                    creating: "monitor",
                    fields: { "monitor.new.type": "statuspage" },
                }),
                "monitor.new.url",
                address,
            );
        const drawn = (m: ModelType) => JSON.stringify(home(Html.inertHtml as never, m));

        it("is looked at after a pause in typing, and only the last one", () => {
            expect(names(typed("status"))).toEqual([]);
            const first = typed("status.pay.te");
            expect(names(first)).toEqual(["WaitForTyping"]);
            const last = type(first.model, "monitor.new.url", "status.pay.test").model;
            const wake = (url: string) => names(update(last, Message.PausedTyping({ url })));
            expect(wake("status.pay.te")).toEqual([]);
            expect(wake("status.pay.test")).toEqual(["LookAtPage"]);
            const late = Message.LookedAtPage({ url: "status.pay.te", page: PAGE });
            expect(update(last, late).model.look?.page).toBeNull();
            expect(drawn(last)).toContain("Looking at the page");
        });

        it("is not looked at for another type of monitor", () => {
            const m = signedIn({ creating: "monitor", fields: { "monitor.new.type": "http" } });
            const other = type(m, "monitor.new.url", "https://status.pay.test");
            expect(names(other)).toEqual([]);
            expect(names(type(other.model, "monitor.new.type", "statuspage"))).toEqual([
                "WaitForTyping",
            ]);
        });

        it("fills in the name, lists the components and sends the chosen ones", () => {
            const url = "status.pay.test";
            const found = update(typed(url).model, Message.LookedAtPage({ url, page: PAGE })).model;
            expect(found.fields["monitor.new.name"]).toBe("Pay");
            expect(drawn(found)).toContain("Major outage");
            const chosen = update(
                found,
                Message.ToggledPick({ key: "monitor.new.components", value: "2" }),
            ).model;
            expect(update(chosen, Message.SubmittedNewMonitor()).commands![0]!.args).toMatchObject({
                payload: {
                    type: "statuspage",
                    name: "Pay",
                    url,
                    components: [{ id: "2", name: "" }],
                    degradedIsDown: false,
                },
            });
            const elsewhere = type(chosen, "monitor.new.url", "status.other.test").model;
            const other = { ...PAGE, name: "Other", components: [PAGE.components[0]!] };
            const next = update(
                elsewhere,
                Message.LookedAtPage({ url: "status.other.test", page: other }),
            ).model;
            expect(next.picks["monitor.new.components"]).toEqual([]);
            expect(next.fields["monitor.new.name"]).toBe("Other");
            const named = type(found, "monitor.new.name", "Mine").model;
            const kept = type(named, "monitor.new.url", "status.other.test").model;
            expect(kept.fields["monitor.new.name"]).toBe("Mine");
        });

        it("warns before saving when the whole page is in trouble, until components are chosen", () => {
            const url = "status.pay.test";
            const warning = "would be down as soon as you save it";
            const found = (page: typeof PAGE) =>
                update(typed(url).model, Message.LookedAtPage({ url, page })).model;
            expect(drawn(found(PAGE))).not.toContain(warning);
            const bad = found({ ...PAGE, problem: "Major outage: Docs" as never });
            expect(drawn(bad)).toContain(warning);
            const slow = found({ ...PAGE, degraded: "Degraded performance: API" as never });
            expect(drawn(slow)).not.toContain(warning);
            expect(drawn(type(slow, "monitor.new.degradedIsDown", "true").model)).toContain(
                warning,
            );
            const chosen = Message.ToggledPick({ key: "monitor.new.components", value: "1" });
            const picked = update(bad, chosen).model;
            expect(drawn(picked)).not.toContain(warning);
            expect(drawn(type(picked, "monitor.new.degradedIsDown", "true").model)).toContain(
                warning,
            );
            const broken = Message.ToggledPick({ key: "monitor.new.components", value: "2" });
            expect(drawn(update(picked, broken).model)).toContain(warning);
            // The name that came from the page goes with it, when another address is typed before it answers.
            const reopened = update(
                update(bad, Message.ClickedCloseCreate()).model,
                Message.ClickedOpenCreate({ kind: "monitor" }),
            ).model;
            const other = type(reopened, "monitor.new.url", "status.other.test").model;
            const named = { ...PAGE, name: "Other", url: "https://status.other.test/" };
            expect(
                update(other, Message.LookedAtPage({ url: "status.other.test", page: named })).model
                    .fields["monitor.new.name"],
            ).toBe("Other");
            const closed = update(picked, Message.ClickedCloseCreate()).model;
            const again = update(closed, Message.ClickedOpenCreate({ kind: "monitor" })).model;
            expect(again.picks["monitor.new.components"]).toEqual(["1"]);
        });

        it("says at once when it is not a page that can be followed", () => {
            const url = "example.com/x";
            const failed = update(
                typed(url).model,
                Message.FailedLook({ url, error: "It reads other pages", unauthorized: false }),
            ).model;
            expect(drawn(failed)).toContain("It reads other pages");
        });

        it("sends the components only when they were changed, so a form opened earlier undoes nothing", () => {
            const at = (...ids: string[]) =>
                monitor("m", {
                    type: "statuspage",
                    target: "https://status.pay.test/",
                    components: ids.map((id) => ({ id, name: id })),
                });
            const opened = update(
                signedIn({ monitors: [at("1")] }),
                Message.ClickedEditMonitor({ id: "m" }),
            ).model;
            // Someone else chooses another one, and the list is loaded again.
            const later = { ...opened, monitors: [at("2")] };
            const sent = (model: typeof opened) =>
                (
                    update(model, Message.SubmittedSettings({ id: "m" })).commands![0]!
                        .args as unknown as { payload: { data: Record<string, unknown> } }
                ).payload.data;
            expect(sent(later)).toMatchObject({ name: "m" });
            expect(sent(later)).not.toHaveProperty("components");
            const toggle = (model: typeof opened, value: string) =>
                update(model, Message.ToggledPick({ key: "set.components", value })).model;
            expect(sent(toggle(later, "1")).components).toEqual([]);
            expect(sent(toggle(toggle(later, "1"), "1"))).not.toHaveProperty("components");
            // The page answers after that, and no longer lists what the form was opened with.
            const url = "https://status.pay.test/";
            const page = { ...PAGE, url, components: [PAGE.components[1]!] };
            const looked = update(later, Message.LookedAtPage({ url, page })).model;
            expect(looked.look?.page).toBeTruthy();
            expect(sent(looked)).not.toHaveProperty("components");
        });

        it("loads the monitors again when a save is refused, so the form opens with what is saved now", () => {
            const failed = (scope: string) =>
                names(
                    update(
                        signedIn({}),
                        Message.FailedRequest({ scope, error: "Changed", unauthorized: false }),
                    ),
                );
            expect(failed("form:settings")).toEqual(["LoadMonitors"]);
            expect(failed("form:monitor")).toEqual([]);
        });

        it("shows the saved components while the page is away", () => {
            const m = monitor("m", {
                type: "statuspage",
                target: "https://status.pay.test/",
                components: [{ id: "9", name: "Payouts" }],
            });
            const opened = update(
                signedIn({ monitors: [m] }),
                Message.ClickedEditMonitor({ id: "m" }),
            );
            expect(names(opened)).toEqual(["WaitForTyping"]);
            const url = m.target;
            const away = Message.FailedLook({ url, error: "timed out", unauthorized: false });
            const view = JSON.stringify(
                monitorPage(Html.inertHtml as never, update(opened.model, away).model, "m"),
            );
            expect(view).toContain("Payouts");
            const back = update(opened.model, Message.LookedAtPage({ url, page: PAGE })).model;
            expect(back.picks["set.components"]).toEqual(["9"]);
            const retyped = type(opened.model, "set.url", "status.pay.test").model;
            const same = Message.LookedAtPage({ url: "status.pay.test", page: PAGE });
            expect(update(retyped, same).model.picks["set.components"]).toEqual(["9"]);
            const tried = update(
                type(opened.model, "set.url", "status.other.test").model,
                Message.LookedAtPage({ url: "status.other.test", page: { ...PAGE, url: "x" } }),
            ).model;
            expect(tried.picks["set.components"]).toEqual([]);
            const again = type(tried, "set.url", "").model;
            expect(again.picks["set.components"]).toEqual(["9"]);
            // An answer that comes after the form was closed goes nowhere.
            const closed = update(opened.model, Message.ClickedCancelEdit()).model;
            const left = { ...opened.model, editing: null };
            expect(update(left, Message.LookedAtPage({ url, page: PAGE })).model.fields).toEqual(
                left.fields,
            );
            const late = update(closed, Message.LookedAtPage({ url, page: PAGE })).model;
            expect(late.fields["monitor.new.name"]).toBeUndefined();
        });

        it("is looked at again when the form opens from the search with an address left in it", () => {
            const left = typed("status.pay.test").model;
            const away = {
                ...left,
                look: null,
                creating: null,
                picks: { "monitor.new.components": ["1"] },
            };
            const search = { ...away.search, opening: "monitor" };
            const opened = update(
                { ...away, search },
                Message.ChangedUrl({ url: url("/") as never }),
            );
            expect(names(opened)).toContain("WaitForTyping");
            expect(opened.model.picks["monitor.new.components"]).toEqual(["1"]);
        });
    });

    it("says no answer, not down, when a status page cannot be read", () => {
        const at = (error: string) =>
            statusOf(
                monitor("m", {
                    type: "statuspage",
                    state: "down",
                    last: { ...monitor("m").last!, ok: false, error },
                }),
            ).label;
        expect(at("Cannot read the status page: timed out after 10s")).toBe("No answer");
        expect(at("Major outage: API")).toBe("Down");
    });

    it("builds a new monitor from the form, converting seconds, and refuses what the server would", () => {
        const fields = {
            "monitor.new.name": "Site",
            "monitor.new.url": "https://example.com",
            "monitor.new.interval": "120",
            "monitor.new.retries": "2",
            "monitor.new.timeout": "5",
        };
        const m = signedIn({ fields, picks: { "monitor.new.channels": ["c1"] } });
        const sent = update(m, Message.SubmittedNewMonitor());
        expect(names(sent)).toEqual(["RunMutation"]);
        expect(sent.commands![0]!.args).toMatchObject({
            op: "createMonitor",
            scope: "form:monitor",
            payload: {
                name: "Site",
                type: "http",
                url: "https://example.com",
                intervalSec: 120,
                retries: 2,
                timeoutMs: 5000,
                channelIds: ["c1"],
            },
        });
        const tooFast = update(
            { ...m, fields: { ...fields, "monitor.new.interval": "10" } },
            Message.SubmittedNewMonitor(),
        );
        expect(tooFast.commands).toBeUndefined();
        expect(tooFast.model.errors["form:monitor"]).toMatch(
            /Interval must be a whole number from 20/,
        );
        expect(
            update(
                { ...m, fields: { ...fields, "monitor.new.url": "" } },
                Message.SubmittedNewMonitor(),
            ).model.errors["form:monitor"],
        ).toMatch(/address/);
    });

    it("needs a host and port for a TCP monitor, and a status range that makes sense for HTTP", () => {
        const base = { creating: true };
        expect(
            monitorPayload(
                "m",
                { "m.name": "db", "m.type": "tcp", "m.host": "db.example.com", "m.port": "5432" },
                {},
                base,
            ),
        ).toMatchObject({
            ok: true,
            value: { type: "tcp", host: "db.example.com", port: 5432 },
        });
        expect(
            monitorPayload(
                "m",
                { "m.name": "db", "m.type": "tcp", "m.host": "db.example.com", "m.port": "99999" },
                {},
                base,
            ).ok,
        ).toBe(false);
        expect(
            monitorPayload(
                "m",
                {
                    "m.name": "s",
                    "m.url": "https://x.test",
                    "m.statusCodes": "500-200x",
                },
                {},
                base,
            ).ok,
        ).toBe(false);
        expect(
            monitorPayload(
                "m",
                { "m.name": "c", "m.type": "cert", "m.url": "https://x.test", "m.certWarn": "30" },
                {},
                base,
            ),
        ).toMatchObject({ ok: true, value: { certWarnDays: 30 } });
    });

    it("reads the options of each monitor type and only those", () => {
        const base = { creating: true };
        const http = monitorPayload(
            "m",
            {
                "m.name": "api",
                "m.url": "https://x.test",
                "m.method": "POST",
                "m.statusCodes": "200-299, 301",
                "m.headers": "Authorization: Bearer abc\nX-Env: prod",
                "m.body": '{"a":1}',
                "m.ignoreTls": "true",
                "m.followRedirects": "false",
                "m.invert": "true",
                "m.maxResponse": "800",
                "m.jsonPath": "data.ok",
                "m.jsonOp": "contains",
                "m.jsonExpected": "yes",
                "m.retryInterval": "15",
                "m.resend": "30",
                "m.group": "Prod",
                "m.tags": "api, eu:#1d9bf0",
                "m.description": "the api",
            },
            {},
            base,
        );
        expect(http).toMatchObject({
            ok: true,
            value: {
                method: "POST",
                acceptedStatus: "200-299,301",
                headers: [
                    { name: "Authorization", value: "Bearer abc" },
                    { name: "X-Env", value: "prod" },
                ],
                body: '{"a":1}',
                ignoreTls: true,
                followRedirects: false,
                invert: true,
                maxResponseMs: 800,
                jsonPath: "data.ok",
                jsonOp: "contains",
                jsonExpected: "yes",
                retryIntervalSec: 15,
                resendMinutes: 30,
                group: "Prod",
                tags: [
                    { name: "api", color: "#64748b" },
                    { name: "eu", color: "#1d9bf0" },
                ],
                description: "the api",
            },
        });
        expect(
            monitorPayload("m", { "m.name": "p", "m.type": "ping", "m.host": "x.test" }, {}, base),
        ).toMatchObject({ ok: true, value: { type: "ping", host: "x.test" } });
        const dns = monitorPayload(
            "m",
            {
                "m.name": "d",
                "m.type": "dns",
                "m.host": "x.test",
                "m.dnsType": "MX",
                "m.dnsServer": "1.1.1.1",
                "m.keyword": "mail",
            },
            {},
            base,
        );
        expect(dns).toMatchObject({
            ok: true,
            value: { dnsType: "MX", dnsServer: "1.1.1.1", keyword: "mail" },
        });
        const push = monitorPayload(
            "m",
            { "m.name": "job", "m.type": "push", "m.invert": "true" },
            {},
            base,
        );
        expect(push).toMatchObject({ ok: true, value: { type: "push" } });
        expect("invert" in (push as any).value).toBe(false);
        expect("url" in (push as any).value).toBe(false);
        expect(
            monitorPayload(
                "m",
                { "m.name": "w", "m.type": "websocket", "m.url": "wss://x.test/s" },
                {},
                base,
            ),
        ).toMatchObject({ ok: true, value: { type: "websocket", url: "wss://x.test/s" } });
        for (const bad of [
            { "m.headers": "no colon here" },
            { "m.tags": "x:red" },
            { "m.jsonPath": "a.b" },
            { "m.maxResponse": "-1" },
        ] as Record<string, string>[])
            expect(
                monitorPayload("m", { "m.name": "s", "m.url": "https://x.test", ...bad }, {}, base)
                    .ok,
            ).toBe(false);
    });

    it("keeps a saved header value by sending the name with an empty value", () => {
        const m = monitor("h", {
            headerNames: ["Authorization"],
            tags: [{ name: "eu", color: "#1d9bf0" }],
        });
        expect(settingsFields(m)["set.headers"]).toBe("Authorization: ");
        expect(settingsFields(m)["set.tags"]).toBe("eu:#1d9bf0");
        const open = update(signedIn({ monitors: [m] }), Message.ClickedEditMonitor({ id: "h" }));
        const saved = update(open.model, Message.SubmittedSettings({ id: "h" }));
        const data = (saved.commands![0]!.args as any).payload.data;
        expect(data.headers).toEqual([{ name: "Authorization", value: "" }]);
    });

    it("edits a monitor starting from its values, and leaves the address alone when it is not retyped", () => {
        const m = monitor("a", { keyword: "ok", intervalSec: 90, timeoutMs: 8000 });
        const open = update(signedIn({ monitors: [m] }), Message.ClickedEditMonitor({ id: "a" }));
        expect(open.model.editing).toBe("a");
        expect(open.model.fields).toMatchObject({
            "set.name": "a",
            "set.interval": "90",
            "set.timeout": "8",
            "set.keyword": "ok",
            "set.url": "",
        });
        const saved = update(open.model, Message.SubmittedSettings({ id: "a" }));
        const payload = (
            saved.commands![0]!.args as { payload: { id: string; data: Record<string, unknown> } }
        ).payload;
        expect(payload.id).toBe("a");
        expect(payload.data).toMatchObject({ intervalSec: 90, timeoutMs: 8000, keyword: "ok" });
        expect("url" in payload.data).toBe(false);
        expect(settingsFields(m)["set.type"]).toBe("http");
    });

    it("clears a form and reloads the data when a write goes through", () => {
        const m = signedIn({
            busy: ["form:channel"],
            fields: { "channel.name": "x", "channel.url": "y", "signin.email": "keep" },
        });
        const done = update(
            m,
            Message.SucceededMutation({ op: "createChannel", scope: "form:channel" }),
        );
        expect(done.model.busy).toEqual([]);
        expect(done.model.fields).toEqual({ "signin.email": "keep" });
        expect(names(done)).toEqual(["LoadWorkspace", "LoadMonitors", "LoadAdmin"]);
    });

    it("opens the channel dialog on the kind picked from the Add channel menu", () => {
        const { model } = update(signedIn(), Message.ClickedAddChannel({ kind: "ntfy" }));
        expect(model.creating).toBe("channel");
        expect(model.fields["channel.kind"]).toBe("ntfy");
        expect(
            channelPayload({ ...model.fields, "channel.name": "n", "channel.topic": "t" }),
        ).toMatchObject({ ok: true, value: { kind: "ntfy" } });
    });

    it("validates a channel, a status page address and a maintenance window", () => {
        expect(update(signedIn(), Message.SubmittedChannel()).model.errors["form:channel"]).toMatch(
            /name/,
        );
        const page = (slug: string) =>
            update(
                signedIn({ fields: { "page.slug": slug, "page.title": "T" } }),
                Message.SubmittedPage(),
            );
        expect(page("Bad Slug").model.errors["form:page"]).toMatch(/lowercase/);
        expect(names(page("acme"))).toEqual(["RunMutation"]);
        const start = toLocalInput(Date.UTC(2026, 11, 1, 10));
        const end = toLocalInput(Date.UTC(2026, 11, 1, 12));
        expect(
            windowPayload(
                { "win.title": "t", "win.start": start, "win.end": end },
                { "win.monitors": ["a"] },
            ),
        ).toMatchObject({ ok: true });
        expect(
            windowPayload(
                { "win.title": "t", "win.start": end, "win.end": start },
                { "win.monitors": ["a"] },
            ),
        ).toMatchObject({ ok: false });
        expect(
            windowPayload({ "win.title": "t", "win.start": start, "win.end": end }, {}),
        ).toMatchObject({ ok: false });
        expect(fromLocalInput(toLocalInput(1_700_000_000_000))).toBe(
            Math.floor(1_700_000_000_000 / 60_000) * 60_000,
        );
    });

    it("builds a channel from the settings of its kind, and a repeating window from its schedule", () => {
        expect(
            channelPayload({
                "channel.name": "n",
                "channel.kind": "ntfy",
                "channel.topic": " t ",
                "channel.recovery": "no",
            }),
        ).toEqual({
            ok: true,
            value: { name: "n", kind: "ntfy", config: { topic: "t" }, sendOnRecovery: false },
        });
        expect(channelPayload({ "channel.name": "n", "channel.kind": "telegram" })).toMatchObject({
            ok: false,
            error: "Bot token is required",
        });
        const monitors = { "win.monitors": ["a"], "win.weekdays": ["1", "3"] };
        expect(
            windowPayload(
                {
                    "win.title": "t",
                    "win.kind": "weekly",
                    "win.time": "03:15",
                    "win.tz": "Europe/Berlin",
                },
                monitors,
            ),
        ).toEqual({
            ok: true,
            value: {
                title: "t",
                kind: "weekly",
                monitorIds: ["a"],
                startTime: "03:15",
                durationMin: 60,
                timezone: "Europe/Berlin",
                activeFrom: null,
                activeUntil: null,
                weekdays: [1, 3],
            },
        });
        expect(
            windowPayload(
                { "win.title": "t", "win.kind": "monthly", "win.monthDays": "1, 15" },
                monitors,
            ),
        ).toMatchObject({ ok: true, value: { monthDays: [1, 15] } });
        expect(
            windowPayload(
                { "win.title": "t", "win.kind": "monthly", "win.monthDays": "40" },
                monitors,
            ),
        ).toMatchObject({ ok: false });
        expect(windowPayload({ "win.title": "t", "win.kind": "manual" }, monitors)).toEqual({
            ok: true,
            value: { title: "t", kind: "manual", monitorIds: ["a"] },
        });
    });

    it("builds the page and delete writes the right way", () => {
        const withPage = signedIn({
            pages: [
                {
                    id: "p1",
                    slug: "s",
                    title: "S",
                    description: "",
                    domain: null,
                    domainToken: null,
                    domainVerifiedAt: null,
                    logoUrl: "",
                    footer: "",
                    customCss: "",
                    theme: "auto",
                    showCertExpiry: false,
                    noindex: false,
                    locked: false,
                    emailUpdates: "off",
                    ...DEFAULT_LOOK,
                    groups: [{ name: "A", monitorIds: ["a"] }],
                },
            ],
            fields: { "group.p1.name": "B" },
            picks: { "group.p1.monitors": ["b"] },
        });
        const add = update(withPage, Message.SubmittedGroup({ pageId: "p1" }));
        expect(add.commands![0]!.args).toMatchObject({
            op: "updatePage",
            payload: {
                id: "p1",
                data: {
                    groups: [
                        { name: "A", monitorIds: ["a"] },
                        { name: "B", monitorIds: ["b"] },
                    ],
                },
            },
        });
        const remove = update(withPage, Message.ClickedRemoveGroup({ pageId: "p1", index: 0 }));
        expect(remove.commands![0]!.args).toMatchObject({ payload: { data: { groups: [] } } });
        expect(
            update(signedIn(), Message.ClickedDelete({ kind: "monitor", id: "a" })).commands![0]!
                .args,
        ).toMatchObject({ op: "deleteMonitor", payload: { id: "a" } });
        expect(
            update(signedIn(), Message.ClickedPause({ id: "a", paused: true })).commands![0]!.args,
        ).toMatchObject({ op: "updateMonitor", payload: { id: "a", data: { paused: true } } });
    });
});

describe("what the screens say", () => {
    it("names each state in words, with maintenance and pause ahead of the last check", () => {
        expect(statusOf(monitor("a"))).toEqual({ tone: "up", label: "Up" });
        expect(statusOf(monitor("a", { state: "down" }))).toEqual({ tone: "down", label: "Down" });
        expect(statusOf(monitor("a", { failures: 1 }))).toEqual({
            tone: "warn",
            label: "Retrying 1/1",
        });
        expect(statusOf(monitor("a", { state: "down", maintenance: true }))).toEqual({
            tone: "maintenance",
            label: "Maintenance",
        });
        expect(statusOf(monitor("a", { paused: true }))).toEqual({ tone: "idle", label: "Paused" });
        expect(statusOf(monitor("a", { state: "pending", last: null }))).toEqual({
            tone: "idle",
            label: "Waiting",
        });
        expect(statusOf(monitor("a"), true).label).toBe("Checking");
    });

    it("headlines the board, and counts only live monitors in the strip", () => {
        expect(summarize([])).toEqual({ tone: "idle", text: "Nothing to watch yet" });
        expect(summarize([monitor("a"), monitor("b")])).toEqual({
            tone: "up",
            text: "All systems operational",
        });
        expect(summarize([monitor("a"), monitor("b", { state: "down" })])).toEqual({
            tone: "down",
            text: "1 monitor is down",
        });
        expect(summarize([monitor("a", { paused: true })]).tone).toBe("idle");
        expect(summarize([monitor("a", { maintenance: true })]).tone).toBe("maintenance");
        expect(
            stats([
                monitor("a", { avgLatencyMs: 100, uptime24h: 100 }),
                monitor("b", { avgLatencyMs: 300, uptime24h: 99 }),
                monitor("c", { paused: true }),
            ]),
        ).toMatchObject({
            total: 3,
            up: 2,
            down: 0,
            avgLatencyMs: 200,
            uptime24h: 99.5,
        });
        expect(formatPct(99.95)).toBe("99.95%");
        expect(formatPct(100)).toBe("100%");
        expect(formatPct(null)).toBe("n/a");
    });

    it("counts each monitor once, the same for the cards and the filter", () => {
        const fresh = { state: "pending", last: null } as const;
        const all = [
            monitor("up"),
            monitor("retrying", { failures: 1 }),
            monitor("down", { state: "down" }),
            monitor("new", fresh),
            monitor("never up", { state: "pending", failures: 1 }),
            monitor("window", { state: "down", maintenance: true }),
            monitor("off", { ...fresh, paused: true }),
        ];
        expect(all.map(bucketOf)).toEqual([
            "up",
            "up",
            "down",
            "waiting",
            "waiting",
            "maintenance",
            "paused",
        ]);
        expect(stats(all)).toMatchObject({ total: 7, up: 2, down: 1, waiting: 2 });
    });

    it("draws the response chart: a line over the answers, a break at a gap, a mark at an outage", () => {
        const now = 100 * 3_600_000;
        const t = (hoursAgo: number) => now - hoursAgo * 3_600_000;
        const g = chartGeometry(
            [
                { t: t(24), latencyMs: 100, down: false },
                { t: t(18), latencyMs: 310, down: false },
                { t: t(12), latencyMs: null, down: true },
                { t: t(12) + 600_000, latencyMs: null, down: true },
                { t: t(6), latencyMs: 150, down: false },
            ],
            now,
        );
        expect(g.yTicks.map((x) => x.label)).toEqual([
            "0 ms",
            "100 ms",
            "200 ms",
            "300 ms",
            "400 ms",
        ]);
        expect(g.line).toBe("M0 75 L25 22.5 M75 62.5 h0");
        expect(g.area).toBe("0% 100%, 0% 75%, 25% 22.5%, 25% 100%, 75% 100%, 75% 62.5%, 75% 100%");
        expect(g.downs).toEqual([{ left: 50, width: 1.39 }]);
        expect(g.columns.map((c) => c.left)).toEqual([0, 12.5, 37.5, 50.35, 62.85]);
        expect(g.xTicks.at(-1)).toEqual({ x: 100, label: "now" });
        expect(g.xTicks.length).toBeGreaterThanOrEqual(4);
        expect(chartGeometry([], now).line).toBe("");
    });

    it("joins failed samples in a row into one outage, however far apart the checks are", () => {
        const hour = 3_600_000;
        const now = 24 * hour;
        const series = [true, true, true, false, true].map((down, i) => ({
            t: i * 6 * hour,
            latencyMs: down ? null : 100,
            down,
        }));
        expect(chartGeometry(series.slice(0, 4), now).downs).toEqual([{ left: 0, width: 50.69 }]);
        expect(chartGeometry(series, now).downs).toHaveLength(2);
    });

    it("fills nothing under the response chart when every check failed", () => {
        const drawn = (latencyMs: number | null) =>
            JSON.stringify(
                responseChart(
                    Html.inertHtml as never,
                    [{ t: 0, latencyMs, down: latencyMs === null }],
                    1,
                ),
            );
        expect(drawn(100)).toContain("chart-area");
        expect(drawn(null)).toContain("chart-down");
        expect(drawn(null)).not.toContain("chart-area");
    });

    it("gives the keyboard one stop on the response chart, and says the sample it is on", () => {
        const series = [
            {
                t: 0,
                latencyMs: 80,
                down: false,
                timing: { dnsMs: 4, connectMs: 12, tlsMs: null, waitMs: 60, downloadMs: 3 },
            },
            { t: 600_000, latencyMs: null, down: true },
            { t: 1_200_000, latencyMs: 95, down: true },
            // In maintenance: every check was answered too slowly, and then one failed without parts.
            {
                t: 1_800_000,
                latencyMs: null,
                down: false,
                timing: { dnsMs: 4, connectMs: 12, tlsMs: null, waitMs: 900, downloadMs: 3 },
            },
            { t: 2_400_000, latencyMs: null, down: false },
            { t: 3_000_000, latencyMs: 95, down: true },
        ];
        const drawn = (picked?: number) =>
            JSON.stringify(
                responseChart(
                    Html.inertHtml as never,
                    series,
                    3_000_000,
                    picked === undefined ? {} : { chart: String(picked) },
                ),
            );
        const spoken = (i: number) =>
            drawn(series[i]!.t).match(/"aria-valuetext":"([^"]*)"/)?.[1] ?? "";
        expect(drawn().match(/"range"/g)).toHaveLength(1);
        // The latest sample until one is picked, and the nearest one after a refresh moved them.
        expect(drawn()).toContain(", some checks failed, 95 ms");
        expect(spoken(0)).toEndWith(
            ", 80 ms, DNS 4 ms, Connect 12 ms, Waiting 60 ms, Download 3 ms",
        );
        expect(spoken(1)).toEndWith(", Down");
        expect(drawn(590_000)).toContain(", Down");
        expect(spoken(3)).toEndWith(
            ", Failed, DNS 4 ms, Connect 12 ms, Waiting 900 ms, Download 3 ms",
        );
        expect(spoken(4)).toEndWith(", Failed");
    });

    it("scales the response chart to the slowest answer, in round steps", () => {
        const top = (latencyMs: number) =>
            chartGeometry([{ t: 0, latencyMs, down: false }], 1).yTicks.at(-1)!.label;
        expect([0, 9, 40, 200, 201, 4100].map(top)).toEqual([
            "4 ms",
            "10 ms",
            "40 ms",
            "200 ms",
            "300 ms",
            "6000 ms",
        ]);
    });
});

describe("dithered background", () => {
    it("reports its mount without changing the Model or running a Command", () => {
        const model = signedIn();
        const result = update(model, Message.CompletedMountBackdrop());
        expect(result.model).toBe(model);
        expect(names(result)).toEqual([]);
    });
});

describe("teams", () => {
    const workspace = {
        userId: "u1",
        org: { id: "o1", name: "ada's team" },
        role: "owner",
        orgs: [{ id: "o1", name: "ada's team" }],
        mail: true,
    };
    const inTeam = (extra: Partial<ModelType> = {}) =>
        signedIn({ route: AppRoute.Settings({ tab: "team" }), workspace, ...extra });

    it("parses /team and /invite/:id, and an invitation page is open to anyone once the session is known", () => {
        for (const [path, tab] of [
            ["/team", "team"],
            ["/team/", "team"],
            ["/settings", "profile"],
        ] as const)
            expect(urlToRoute(url(path))).toMatchObject({ _tag: "Settings", tab });
        expect(urlToRoute(url("/settings/security"))).toMatchObject({
            _tag: "Settings",
            tab: "security",
        });
        expect(urlToRoute(url("/invite/inv1"))).toMatchObject({ _tag: "Invite", id: "inv1" });
        const out = { ...emptyModel(AppRoute.Invite({ id: "i" }), 0), session: SESSION.SignedOut };
        expect(screenOf(out)).toBe("Invite");
        expect(screenOf(emptyModel(AppRoute.Invite({ id: "i" }), 0))).toBe("loading");
        expect(screenOf({ ...out, instance, route: AppRoute.Settings({ tab: "team" }) })).toBe(
            "signIn",
        );
    });

    it("loads the workspace, then the team of that organization", () => {
        const r = update(inTeam({ workspace: null }), Message.LoadedWorkspace({ workspace }));
        expect(r.model.workspace).toEqual(workspace);
        expect(r.commands?.[0]).toMatchObject({ name: "LoadTeam", args: { orgId: "o1" } });
        expect(
            names(update(signedIn({ workspace: null }), Message.LoadedWorkspace({ workspace }))),
        ).toEqual([]);
    });

    it("keeps the invitation a signed-out visitor came for, and returns to it after signing in", () => {
        const first = init(url("/invite/inv1"));
        expect(first.model.returnTo).toBe("/invite/inv1");
        const out = update(first.model, Message.LoadedSession({ user: null })).model;
        expect(out.returnTo).toBe("/invite/inv1");
        const atSignIn = update(out, Message.ChangedUrl({ url: url("/signin") })).model;
        const user = { id: "u2", email: "eve@example.com", name: "eve" };
        const r = update(atSignIn, Message.SucceededAuth({ user }));
        expect(r.model.returnTo).toBeNull();
        expect(r.commands?.find((c) => c.name === "Navigate")).toMatchObject({
            args: { href: "/invite/inv1" },
        });
    });

    it("checks the invite form, then sends the address and role for the active organization", () => {
        const bad = update(inTeam({ fields: { "team.email": "nope" } }), Message.SubmittedInvite());
        expect(names(bad)).toEqual([]);
        expect(bad.model.errors["form:team"]).toBeDefined();
        const r = update(
            inTeam({ fields: { "team.email": " eve@example.com ", "team.role": "admin" } }),
            Message.SubmittedInvite(),
        );
        expect(r.commands?.[0]).toMatchObject({
            name: "RunMutation",
            args: {
                op: "inviteMember",
                payload: { email: "eve@example.com", role: "admin", organizationId: "o1" },
            },
        });
        const done = update(
            inTeam({ fields: { "team.email": "eve@example.com" } }),
            Message.SucceededMutation({ op: "inviteMember", scope: "form:team" }),
        );
        expect(done.model.fields["team.email"]).toBeUndefined();
        expect(names(done)).toContain("LoadWorkspace");
    });

    it("returns to the page that asked for sign-in, also by way of the other account pages", () => {
        const user = { id: "u2", email: "eve@example.com", name: "eve" };
        const home = (model: ModelType) =>
            update(model, Message.SucceededAuth({ user })).commands?.find(
                (c) => c.name === "Navigate",
            )?.args;
        const go = (model: ModelType, ...paths: string[]) =>
            paths.reduce(
                (m, path) => update(m, Message.ChangedUrl({ url: url(path) })).model,
                model,
            );
        for (const [path, back] of [
            ["/team", "/settings/team"],
            ["/settings", "/settings/profile"],
            ["/settings/locations", "/settings/locations"],
            ["/monitors/m1", "/monitors/m1"],
            ["/notifications", "/notifications"],
            ["/status-pages", "/status-pages"],
            ["/status-pages/p1", "/status-pages/p1"],
            ["/maintenance", "/maintenance"],
            ["/import", "/import"],
            ["/docs", "/"],
        ] as const) {
            const out = update(init(url(path)).model, Message.LoadedSession({ user: null })).model;
            expect(home(go(out, "/signup"))).toEqual({ href: back });
            expect(home(go(out, "/forgot-password", "/signin"))).toEqual({ href: back });
            // Reached from another page, not opened first.
            const docs = update(init(url("/docs")).model, Message.LoadedSession({ user: null }));
            expect(home(go(docs.model, path, "/signup"))).toEqual({ href: back });
        }
        const ended = update(
            signedIn({ route: AppRoute.Maintenance() }),
            Message.LoadedSession({ user: null }),
        ).model;
        expect(home(go(ended, "/signup"))).toEqual({ href: "/maintenance" });
    });

    it("forgets where a person came in once they are signed in, and when they sign out", () => {
        const user = { id: "u1", email: "ada@example.com", name: "ada" };
        const came = update(init(url("/import")).model, Message.LoadedSession({ user })).model;
        expect(came.returnTo).toBeNull();
        const left = update(signedIn({ route: AppRoute.Import() }), Message.CompletedSignOut());
        expect(left.model.returnTo).toBeNull();
    });

    it("sends role changes, removals and cancellations to Better Auth's routes", () => {
        const op = (message: Message) => update(inTeam(), message).commands?.[0];
        expect(op(Message.ChangedMemberRole({ memberId: "m2", role: "admin" }))).toMatchObject({
            args: {
                op: "updateRole",
                payload: { memberId: "m2", role: "admin", organizationId: "o1" },
            },
        });
        expect(op(Message.ClickedRemoveMember({ memberId: "m2" }))).toMatchObject({
            args: { op: "removeMember", payload: { memberIdOrEmail: "m2", organizationId: "o1" } },
        });
        expect(op(Message.ClickedCancelInvitation({ id: "i1" }))).toMatchObject({
            args: { op: "cancelInvitation", payload: { invitationId: "i1" } },
        });
    });

    it("accepting an invitation empties the old organization's data, reloads, and goes to the dashboard", () => {
        const stale = signedIn({
            route: AppRoute.Invite({ id: "i1" }),
            workspace,
            monitors: [monitor("a")],
            monitorsLoaded: true,
            invite: { id: "i1", orgName: "Acme", email: "ada@example.com", role: "member" },
        });
        const r = update(stale, Message.ClickedAcceptInvite({ id: "i1" }));
        expect(r.commands?.[0]).toMatchObject({
            args: { op: "acceptInvite", payload: { id: "i1" } },
        });
        const done = update(
            r.model,
            Message.SucceededMutation({ op: "acceptInvite", scope: "invite:answer" }),
        );
        expect(done.model.monitors).toEqual([]);
        expect(done.model.monitorsLoaded).toBe(false);
        expect(done.model.workspace).toBeNull();
        expect(names(done)).toEqual(
            expect.arrayContaining(["LoadWorkspace", "LoadMonitors", "LoadAdmin", "Navigate"]),
        );
        expect(names(done)).not.toContain("LoadInvite");
    });

    it("declining goes home without reloading, and switching organization reloads the new one's data", () => {
        const decline = update(
            signedIn({ route: AppRoute.Invite({ id: "i1" }), returnTo: "/invite/i1" }),
            Message.SucceededMutation({ op: "declineInvite", scope: "invite:answer" }),
        );
        expect(names(decline)).toEqual(["Navigate"]);
        // A later sign-in in this tab does not come back to an invitation that is answered.
        expect(decline.model.returnTo).toBeNull();
        const two = { ...workspace, orgs: [...workspace.orgs, { id: "o2", name: "Acme" }] };
        const model = signedIn({ workspace: two, monitors: [monitor("a")] });
        expect(names(update(model, Message.ChangedOrg({ id: "o1" })))).toEqual([]);
        const picked = update(model, Message.ChangedOrg({ id: "o2" }));
        expect(picked.commands?.[0]).toMatchObject({
            args: { op: "switchOrg", payload: { id: "o2" } },
        });
        const done = update(
            picked.model,
            Message.SucceededMutation({ op: "switchOrg", scope: "org:switch" }),
        );
        expect(done.model.monitors).toEqual([]);
        expect(names(done)).toEqual(expect.arrayContaining(["LoadWorkspace", "LoadMonitors"]));
    });
});

describe("settings pages and the app frame", () => {
    const at = (path: string, m = signedIn()) =>
        update(m, Message.ChangedUrl({ url: { ...url(path) } }));

    it("loads what each settings tab needs when it opens", () => {
        const open = at("/settings/security", at("/monitors/m1").model);
        expect(open.model.route).toMatchObject({ _tag: "Settings", tab: "security" });
        expect(names(open)).toEqual(["LoadWorkspace", "LoadPasskeys", "LoadAccounts"]);
        expect(names(at("/settings/profile", open.model))).toEqual([
            "LoadWorkspace",
            "LoadAccounts",
        ]);
        expect(names(at("/settings/team", open.model))).toEqual(["LoadWorkspace"]);
    });

    it("opens the Team tab at /team and treats an unknown tab as the first", () => {
        expect(names(at("/team"))).toEqual(["LoadWorkspace"]);
        expect(settingsTab(AppRoute.Settings({ tab: "nope" }))).toBe("profile");
        expect(settingsTab(AppRoute.Settings({ tab: "team" }))).toBe("team");
    });

    it("saves the profile name: refuses an empty one, then updates the account chip", () => {
        const bad = update(
            signedIn({ fields: { "profile.name": "  " } }),
            Message.SubmittedProfile(),
        );
        expect(bad.model.errors["form:profile"]).toBeDefined();
        expect(names(bad)).toEqual([]);
        const ok = update(
            signedIn({ fields: { "profile.name": " Ada L " } }),
            Message.SubmittedProfile(),
        );
        expect(ok.commands?.[0]).toMatchObject({
            name: "RunMutation",
            args: { op: "updateProfile", scope: "form:profile", payload: { name: "Ada L" } },
        });
        const done = update(
            ok.model,
            Message.SucceededMutation({ op: "updateProfile", scope: "form:profile" }),
        );
        expect(done.model.user?.name).toBe("Ada L");
        expect(done.model.done["form:profile"]).toBe("Name saved.");
        expect(done.model.busy).not.toContain("form:profile");
    });

    it("checks the new password before asking, and signs other devices out with it", () => {
        const submit = (fields: Record<string, string>) =>
            update(signedIn({ fields }), Message.SubmittedPassword());
        expect(submit({}).model.errors["form:password"]).toContain("current");
        expect(submit({ "pw.current": "old" }).model.errors["form:password"]).toContain("8");
        expect(
            submit({ "pw.current": "old", "pw.next": "longenough", "pw.confirm": "other" }).model
                .errors["form:password"],
        ).toContain("match");
        const ok = submit({
            "pw.current": "old",
            "pw.next": "longenough",
            "pw.confirm": "longenough",
        });
        expect(ok.commands?.[0]).toMatchObject({
            args: {
                op: "changePassword",
                payload: {
                    currentPassword: "old",
                    newPassword: "longenough",
                    revokeOtherSessions: true,
                },
            },
        });
        const done = update(
            ok.model,
            Message.SucceededMutation({ op: "changePassword", scope: "form:password" }),
        );
        expect(done.model.fields["pw.next"]).toBeUndefined();
        expect(done.model.done["form:password"]).toContain("Password changed");
    });

    it("lists, deletes and reloads passkeys, and signs out other sessions", () => {
        const listed = update(
            signedIn(),
            Message.LoadedPasskeys({
                passkeys: [{ id: "p1", name: null, createdAt: "2026-01-01" }],
            }),
        );
        expect(listed.model.passkeys).toHaveLength(1);
        const del = update(listed.model, Message.ClickedDeletePasskey({ id: "p1" }));
        expect(del.commands?.[0]).toMatchObject({
            args: { op: "deletePasskey", scope: "passkeys:list", payload: { id: "p1" } },
        });
        const onSecurity = { ...del.model, route: AppRoute.Settings({ tab: "security" }) };
        const gone = update(
            onSecurity,
            Message.SucceededMutation({ op: "deletePasskey", scope: "passkeys:list" }),
        );
        expect(names(gone)).toContain("LoadPasskeys");
        expect(gone.model.busy).not.toContain("passkeys:list");
        expect(update(signedIn(), Message.ClickedRevokeOthers()).commands?.[0]).toMatchObject({
            args: { op: "revokeOthers", scope: "form:sessions" },
        });
    });

    it("folds the sidebar and keeps the choice, and the drawer closes on navigation", () => {
        const folded = update(signedIn(), Message.ToggledSidebar());
        expect(folded.model.collapsed).toBe(true);
        expect(folded.commands?.[0]).toMatchObject({
            name: "SaveSidebar",
            args: { collapsed: true },
        });
        const open = update(signedIn(), Message.SetNav({ open: true })).model;
        expect(open.navOpen).toBe(true);
        expect(at("/notifications", open).model.navOpen).toBe(false);
    });
});

describe("API keys and agents", () => {
    const workspace = {
        userId: "u1",
        org: { id: "o1", name: "ada's team" },
        role: "owner",
        orgs: [{ id: "o1", name: "ada's team" }],
        mail: true,
    };
    const onKeys = (extra: Partial<ModelType> = {}) =>
        signedIn({ route: AppRoute.Settings({ tab: "api-keys" }), workspace, ...extra });

    it("parses the API keys tab and the consent screen, which needs an account", () => {
        expect(urlToRoute(url("/settings/api-keys"))).toMatchObject({
            _tag: "Settings",
            tab: "api-keys",
        });
        expect(urlToRoute(url("/oauth/consent"))._tag).toBe("OAuthConsent");
        const out = { ...emptyModel(AppRoute.OAuthConsent(), 0), session: SESSION.SignedOut };
        expect(screenOf({ ...out, instance })).toBe("signIn");
        expect(screenOf({ ...out, session: SESSION.SignedIn })).toBe("OAuthConsent");
    });

    it("lists the keys for owners and admins only", () => {
        const owner = update(onKeys({ workspace: null }), Message.LoadedWorkspace({ workspace }));
        expect(owner.commands?.[0]).toMatchObject({ name: "LoadApiKeys", args: { orgId: "o1" } });
        const member = update(
            onKeys({ workspace: null }),
            Message.LoadedWorkspace({ workspace: { ...workspace, role: "member" } }),
        );
        expect(names(member)).toEqual([]);
    });

    it("names the key, then asks for it with its access and expiry in days", () => {
        const bad = update(onKeys({ fields: { "apikey.name": "  " } }), Message.SubmittedApiKey());
        expect(names(bad)).toEqual([]);
        expect(bad.model.errors["form:apikey"]).toBeDefined();
        const never = update(
            onKeys({ fields: { "apikey.name": " ci " } }),
            Message.SubmittedApiKey(),
        );
        expect(never.commands?.[0]).toMatchObject({
            name: "CreateApiKey",
            args: { payload: { name: "ci", access: "read" } },
        });
        expect((never.commands![0] as any).args.payload).not.toHaveProperty("expiresInDays");
        const days = update(
            onKeys({ fields: { "apikey.name": "ci", "apikey.expiry": "30" } }),
            Message.SubmittedApiKey(),
        );
        expect((days.commands![0] as any).args.payload.expiresInDays).toBe(30);
        const write = update(
            onKeys({ fields: { "apikey.name": "ci", "apikey.access": "write" } }),
            Message.SubmittedApiKey(),
        );
        expect((write.commands![0] as any).args.payload.access).toBe("write");
    });

    it("shows a new secret until the person leaves the tab, and reloads the list", () => {
        const made = update(
            onKeys({ fields: { "apikey.name": "ci" }, busy: ["form:apikey"] }),
            Message.CreatedApiKey({ name: "ci", secret: "uk_secret" }),
        );
        expect(made.model.newKey).toEqual({ name: "ci", secret: "uk_secret" });
        expect(made.model.fields["apikey.name"]).toBeUndefined();
        expect(made.model.busy).toEqual([]);
        expect(names(made)).toEqual(["LoadApiKeys"]);
        const left = update(made.model, Message.ChangedUrl({ url: url("/settings/profile") }));
        expect(left.model.newKey).toBeNull();
        expect(update(made.model, Message.DismissedNewKey()).model.newKey).toBeNull();
    });

    it("revokes only after a second press", () => {
        const first = update(onKeys(), Message.ClickedRevokeKey({ id: "k1" }));
        expect(first.model.revoking).toBe("k1");
        expect(names(first)).toEqual([]);
        expect(update(first.model, Message.ClickedCancelRevoke()).model.revoking).toBeNull();
        const sure = update(first.model, Message.ClickedConfirmRevoke({ id: "k1" }));
        expect(sure.model.revoking).toBeNull();
        expect(sure.commands?.[0]).toMatchObject({
            name: "RunMutation",
            args: { op: "revokeKey", payload: { id: "k1" } },
        });
    });

    it("copies a snippet and says so", () => {
        const r = update(onKeys(), Message.ClickedCopy({ id: "curl", text: "curl ..." }));
        expect(r.commands?.[0]).toMatchObject({
            name: "CopyText",
            args: { id: "curl", text: "curl ..." },
        });
        expect(update(r.model, Message.CompletedCopy({ id: "curl" })).model.done["copy:curl"]).toBe(
            "Copied",
        );
    });

    it("answers a client's consent request, then follows Better Auth back to it", () => {
        const model = signedIn({ route: AppRoute.OAuthConsent() });
        const asked = update(model, Message.ClickedConsent({ accept: true }));
        expect(asked.commands?.[0]).toMatchObject({
            name: "AnswerConsent",
            args: { accept: true },
        });
        expect(asked.model.busy).toContain("oauth");
        const followed = update(
            asked.model,
            Message.CompletedOAuthStep({ href: "http://localhost:1/cb?code=x" }),
        );
        expect(followed.commands?.[0]).toMatchObject({
            name: "LoadHref",
            args: { href: "http://localhost:1/cb?code=x" },
        });
        expect(update(model, Message.LoadedOAuthClient({ name: "Claude" })).model.oauthClient).toBe(
            "Claude",
        );
    });
});

describe("status page settings, passwords and badges", () => {
    const page: StatusPage = {
        id: "p1",
        slug: "s",
        title: "S",
        description: "",
        groups: [],
        domain: null,
        domainToken: null,
        domainVerifiedAt: null,
        logoUrl: "",
        footer: "saved footer",
        customCss: "",
        theme: "auto",
        showCertExpiry: false,
        noindex: false,
        locked: false,
        emailUpdates: "off",
        ...DEFAULT_LOOK,
    };

    it("sends what was typed, keeps what was not, and refuses a logo that is not https", () => {
        expect(
            pageSettingsPayload(page, { "pageset.p1.theme": "dark", "pageset.p1.noindex": "yes" }),
        ).toEqual({
            ok: true,
            value: {
                id: "p1",
                data: {
                    title: "S",
                    slug: "s",
                    description: "",
                    logoUrl: "",
                    footer: "saved footer",
                    customCss: "",
                    theme: "dark",
                    showCertExpiry: false,
                    noindex: true,
                    emailUpdates: "off",
                    ...DEFAULT_LOOK,
                },
            },
        });
        expect(
            pageSettingsPayload(page, { "pageset.p1.logo": "http://x.test/a.png" }),
        ).toMatchObject({
            ok: false,
        });
        expect(pageSettingsPayload(page, { "pageset.p1.slug": "Not an address!" })).toMatchObject({
            ok: false,
        });
        expect(pageSettingsPayload(page, { "pageset.p1.title": " " })).toMatchObject({ ok: false });
        expect(pageSettingsPayload(page, { "pageset.p1.css": "a".repeat(10241) })).toMatchObject({
            ok: false,
        });
        expect(pageSettingsPayload(page, { "pageset.p1.footer": "x".repeat(501) })).toMatchObject({
            ok: false,
        });
    });

    it("refuses a short password in place, and saves or removes one through one mutation", () => {
        const model = signedIn({ pages: [page] });
        const short = update(
            { ...model, fields: { "pagepw.p1": "abc" } },
            Message.SubmittedPagePassword({ pageId: "p1", clear: false }),
        );
        expect(short.commands).toBeUndefined();
        expect(short.model.errors["form:pagepw"]).toBeDefined();
        const set = update(
            { ...model, fields: { "pagepw.p1": "hunter22" } },
            Message.SubmittedPagePassword({ pageId: "p1", clear: false }),
        );
        expect(set.commands?.[0]).toMatchObject({
            name: "RunMutation",
            args: { op: "setPagePassword", payload: { id: "p1", password: "hunter22" } },
        });
        const cleared = update(model, Message.SubmittedPagePassword({ pageId: "p1", clear: true }));
        expect(cleared.commands?.[0]).toMatchObject({
            args: { payload: { id: "p1", password: "" } },
        });
        const done = update(
            { ...set.model, busy: ["form:pagepw"] },
            Message.SucceededMutation({ op: "setPagePassword", scope: "form:pagepw" }),
        );
        expect(done.model.fields["pagepw.p1"]).toBeUndefined();
    });

    it("asks a locked page's visitor for the password, then loads the page again", () => {
        const model = emptyModel(AppRoute.Status({ slug: "s" }), 0);
        const empty = update(model, Message.SubmittedUnlock({ slug: "s" }));
        expect(empty.commands).toBeUndefined();
        expect(empty.model.errors.unlock).toBeDefined();
        const sent = update(
            { ...model, fields: { "unlock.password": "hunter22" } },
            Message.SubmittedUnlock({ slug: "s" }),
        );
        expect(sent.commands?.[0]).toMatchObject({
            name: "UnlockPage",
            args: { slug: "s", password: "hunter22" },
        });
        const opened = update(sent.model, Message.UnlockedPage({ slug: "s" }));
        expect(opened.commands?.[0]).toMatchObject({ name: "LoadPublic", args: { slug: "s" } });
        expect(opened.model.fields["unlock.password"]).toBeUndefined();
        expect(opened.model.busy).not.toContain("unlock");
    });

    it("turns badges on, rotates them and turns them off through one mutation", () => {
        const model = signedIn({});
        for (const [enabled, rotate] of [
            [true, false],
            [true, true],
            [false, false],
        ] as const)
            expect(
                update(model, Message.ClickedBadges({ id: "m", enabled, rotate })).commands?.[0],
            ).toMatchObject({
                args: { op: "setMonitorBadges", payload: { id: "m", enabled, rotate } },
            });
    });

    it("gives a monitor's receivers block its own name, and says what to do with a file that has receivers", () => {
        const id = "1a2b3c4d-0000";
        const model = signedIn({
            monitors: [monitor(id, { type: "alertmanager", pushToken: "t" })],
        });
        const drawn = JSON.stringify(monitorPage(Html.inertHtml as never, model, id));
        expect(drawn).toContain("- name: wakebird-1a2b3c4d");
        expect(drawn).toContain("add only the - name: entry");
    });

    it("heads the address card of a monitor's page like the sections beside it", () => {
        const heading = (type: "push" | "alertmanager", title: string) => {
            const model = signedIn({ monitors: [monitor("m", { type, pushToken: "t" })] });
            const drawn = JSON.stringify(monitorPage(Html.inertHtml as never, model, "m"));
            return drawn.match(
                new RegExp(`"sel":"(h\\d)","data":\\{\\},"children":\\[\\{"text":"${title}"`),
            )?.[1];
        };
        expect(heading("push", "Push address")).toBe("h2");
        expect(heading("alertmanager", "Webhook address")).toBe("h2");
    });

    it("says when an Alertmanager monitor's details could not be loaded, though it has no chart", () => {
        const model = signedIn({
            monitors: [monitor("m", { type: "alertmanager" })],
            errors: { "detail:m": "the server is busy" },
        });
        const drawn = JSON.stringify(monitorPage(Html.inertHtml as never, model, "m"));
        expect(drawn).toContain("the server is busy");
    });

    it("says before badges are on that response time becomes public, where there is one", () => {
        expect(badgeInvitation("http")).toContain("status, uptime and response time");
        expect(badgeInvitation("alertmanager")).toContain("status and uptime");
        expect(badgeInvitation("alertmanager")).not.toContain("response");
    });

    it("offers no response time badge for alerts, which are never asked anything", () => {
        const urls = badgeSnippets("https://up.test", "tok", "am", "alertmanager").map(
            (b) => b.url,
        );
        expect(urls).toHaveLength(4);
        expect(urls.join()).not.toContain("response-time");
    });

    it("sends an Alertmanager monitor its matchers and nothing about schedules", () => {
        const built = monitorPayload(
            "m",
            {
                "m.name": "am",
                "m.type": "alertmanager",
                "m.matchers": " severity=critical ",
                "m.alertExpiry": "48",
            },
            {},
            { creating: true },
        );
        expect(built).toEqual({
            ok: true,
            value: {
                type: "alertmanager",
                name: "am",
                matchers: "severity=critical",
                alertExpiryHours: 48,
                resendMinutes: 0,
                tags: [],
                group: "",
                description: "",
                channelIds: [],
            },
        });
    });

    it("writes badge snippets for each figure, and words certificate days", () => {
        const snippets = badgeSnippets("https://up.test", "tok", "My <site>", "http");
        expect(snippets.map((b) => b.url)).toEqual([
            "https://up.test/badge/tok/status.svg",
            "https://up.test/badge/tok/uptime/24h.svg",
            "https://up.test/badge/tok/uptime/7d.svg",
            "https://up.test/badge/tok/uptime/30d.svg",
            "https://up.test/badge/tok/response-time.svg",
        ]);
        expect(snippets[0]!.markdown).toBe(
            "![My <site> status](https://up.test/badge/tok/status.svg)",
        );
        expect(snippets[0]!.html).toBe(
            '<img src="https://up.test/badge/tok/status.svg" alt="My site status">',
        );
        expect(certNote(1)).toBe("Certificate expires in 1 day");
        expect(certNote(40)).toBe("Certificate expires in 40 days");
        expect(certNote(-2)).toBe("Certificate expired");
        expect(certNote(null)).toBeNull();
    });
});

describe("first account setup", () => {
    const server = (setupNeeded: boolean) => ({
        edition: "self-hosted",
        signUpOpen: false,
        setupNeeded,
        appUrl: "https://app.test",
        domainSlug: null,
        passwordSignIn: true,
        providers: [],
    });
    const signedOut = (route: ModelType["route"], setupNeeded: boolean): ModelType => ({
        ...emptyModel(route, 0),
        session: SESSION.SignedOut,
        instance: server(setupNeeded),
    });

    it("shows how to set up on every way in while there is no account", () => {
        for (const route of [
            AppRoute.Home(),
            AppRoute.SignIn(),
            AppRoute.Notifications(),
            AppRoute.Setup(),
        ]) {
            expect(screenOf(signedOut(route, true))).toBe("Setup");
        }
        expect(screenOf(signedOut(AppRoute.SignIn(), false))).toBe("SignIn");
        expect(screenOf(signedOut(AppRoute.Status({ slug: "s" }), true))).toBe("Status");
    });

    it("still says that the link could not be checked when the session answers later", () => {
        const failed = update(
            { ...emptyModel(AppRoute.Setup(), 0), instance: server(true) },
            Message.FailedRequest({ scope: "form:setup", error: "No answer", unauthorized: false }),
        ).model;
        const later = update(failed, Message.LoadedSession({ user: null })).model;
        expect(later.errors["form:setup"]).toBe("No answer");
    });

    it("leaves /setup for sign-in once there is an account", () => {
        const result = update(
            { ...emptyModel(AppRoute.Setup(), 0), session: SESSION.SignedOut },
            Message.LoadedInstance({ instance: server(false) }),
        );
        expect(names(result)).toEqual(["Replace"]);
    });

    it("forgets that setup was needed once signed in", () => {
        const { model } = update(
            signedOut(AppRoute.Setup(), true),
            Message.SucceededAuth({ user: { id: "u", email: "a@b.co", name: "a" } }),
        );
        expect(model.instance?.setupNeeded).toBe(false);
    });
});

describe("email subscribers in the app", () => {
    const at = (route: ModelType["route"], extra: Partial<ModelType> = {}): ModelType => ({
        ...emptyModel(route, 0),
        ...extra,
    });

    it("asks for an address, then says to check the inbox", () => {
        const empty = update(
            at(AppRoute.Status({ slug: "x" })),
            Message.SubmittedSubscribe({ slug: "x" }),
        );
        expect(empty.model.errors.subscribe).toBe("Enter your email address");
        const sent = update(
            at(AppRoute.Status({ slug: "x" }), { fields: { "subscribe.email": " a@b.com " } }),
            Message.SubmittedSubscribe({ slug: "x" }),
        );
        expect(sent.commands?.[0]).toMatchObject({
            name: "Subscribe",
            args: { slug: "x", email: "a@b.com" },
        });
        const done = update(sent.model, Message.Subscribed());
        expect(done.model.done.subscribe).toBe("Check your inbox to confirm.");
        expect(done.model.fields["subscribe.email"]).toBeUndefined();
    });

    it("loads a page's subscribers, exports the confirmed ones and removes one", () => {
        const opened = update(
            at(AppRoute.Home(), { session: SESSION.SignedIn }),
            Message.ChangedUrl({ url: url("/status-pages/p1") }),
        );
        expect(opened.commands?.[0]).toMatchObject({
            name: "LoadSubscribers",
            args: { pageId: "p1" },
        });
        const model = at(AppRoute.StatusPage({ id: "p1" }), {
            pages: [{ id: "p1", slug: "acme" } as ModelType["pages"][number]],
            subscribers: {
                pageId: "p1",
                list: {
                    confirmed: 1,
                    pending: 1,
                    items: [
                        { id: "s1", email: "a@b.com", createdAt: 0, confirmedAt: 0 },
                        { id: "s2", email: "c@d.com", createdAt: 0, confirmedAt: null },
                    ],
                },
            },
        });
        const late = (pageId: string) =>
            update(
                model,
                Message.LoadedSubscribers({
                    pageId,
                    list: { confirmed: 0, pending: 0, items: [] },
                }),
            ).model.subscribers;
        expect(late("p2")).toEqual(model.subscribers);
        expect(late("p1")?.list.items).toEqual([]);
        const exported = update(model, Message.ClickedExportSubscribers({ pageId: "p1" }));
        expect(exported.commands?.[0]).toMatchObject({
            name: "DownloadCsv",
            args: {
                name: "subscribers-acme.csv",
                text: "email,status,since\r\na@b.com,confirmed,1970-01-01T00:00:00.000Z\r\n",
            },
        });
        const removed = update(model, Message.ClickedDelete({ kind: "subscriber", id: "s1" }));
        expect(removed.commands?.[0]).toMatchObject({
            args: { op: "deleteSubscriber", payload: { id: "s1" } },
        });
    });
});

describe("locations", () => {
    const places = [
        { id: "server", name: "This server", builtin: true, status: "online" },
        { id: "fra", name: "Frankfurt", builtin: false, status: "offline" },
    ].map((l) => ({ ...l, lastSeenAt: null, channelId: null, lastFailure: null, monitors: 0 }));

    it("starts a new monitor on the server, and saves that as no choice at all", () => {
        const opened = update(
            signedIn({ locations: places }),
            Message.ClickedOpenCreate({ kind: "monitor" }),
        ).model;
        expect(opened.picks["monitor.new.locations"]).toEqual(["server"]);
        // The Ctrl+K menu opens it from another page by going to the list.
        const away = signedIn({ locations: places });
        const arrived = update(
            { ...away, search: { ...away.search, opening: "monitor" } },
            Message.ChangedUrl({ url: url("/") }),
        ).model;
        expect(arrived.creating).toBe("monitor");
        expect(arrived.picks["monitor.new.locations"]).toEqual(["server"]);
        const fields = { "monitor.new.name": "a", "monitor.new.url": "https://a.test" };
        const payload = (locations: string[], type = "http") =>
            monitorPayload(
                "monitor.new",
                { ...fields, "monitor.new.type": type },
                { "monitor.new.locations": locations },
                { creating: true },
            );
        const alone = payload(["server"]);
        expect(alone.ok && "locationIds" in alone.value).toBe(false);
        expect(payload(["server", "fra"])).toMatchObject({
            ok: true,
            value: { locationIds: ["server", "fra"], locationRule: "most" },
        });
        expect(payload([])).toMatchObject({ ok: false, error: "Choose at least one location" });
        for (const type of ["push", "alertmanager", "statuspage"]) {
            // Ticked for another type before this one was chosen.
            const other = payload(["server", "fra"], type);
            expect(other).toMatchObject({ ok: true, value: { type } });
            expect(other.ok && "locationIds" in other.value).toBe(false);
            expect(payload([], type)).toMatchObject({ ok: true });
        }
        const offered = (type: string) =>
            JSON.stringify(
                monitorPage(
                    Html.inertHtml as never,
                    { ...arrived, fields: { "monitor.new.type": type } },
                    "none",
                ),
            ).includes("Check it from");
        expect(["http", "ping", "push", "alertmanager", "statuspage"].map(offered)).toEqual([
            true,
            true,
            false,
            false,
            false,
        ]);
    });

    it("goes back to the server alone when an edit unticks the others", () => {
        const m = monitor("a", { locationIds: ["server", "fra"], locationRule: "any" });
        const editing = update(
            signedIn({ monitors: [m], locations: places }),
            Message.ClickedEditMonitor({ id: "a" }),
        ).model;
        expect(editing.fields["set.locationRule"]).toBe("any");
        const off = update(
            editing,
            Message.ToggledPick({ key: "set.locations", value: "fra" }),
        ).model;
        expect(monitorPayload("set", off.fields, off.picks, { creating: false })).toMatchObject({
            ok: true,
            value: { locationIds: [] },
        });
    });

    it("goes by the saved locations at once, before the list has loaded again", () => {
        const answered = (locationIds: string[]) => {
            const broken = [{ id: "fra", name: "Frankfurt", at: 1 }];
            const old = { locationIds: ["fra"], unchecked: true, undecided: true, broken };
            const answer = { id: "a", type: "http", url: "https://a.test", headers: [] };
            const { model } = update(
                signedIn({ monitors: [monitor("a", old)], locations: places, editing: "a" }),
                Message.SucceededMutation({
                    op: "updateMonitor",
                    scope: "form:settings",
                    answer: { ...answer, locationIds, locationRule: "any" },
                }),
            );
            const again = update(model, Message.ClickedEditMonitor({ id: "a" })).model;
            expect(again.fields["set.locationRule"]).toBe("any");
            return { row: model.monitors[0], picks: again.picks["set.locations"] };
        };
        const kept = answered(["server", "fra"]);
        expect(kept.picks).toEqual(["server", "fra"]);
        expect(kept.row).toMatchObject({ unchecked: true, undecided: true });
        expect(kept.row!.broken).toHaveLength(1);
        // The server alone waits for no location.
        const alone = answered([]);
        expect(alone.picks).toEqual(["server"]);
        expect(alone.row).toMatchObject({ unchecked: false, undecided: false, broken: [] });
    });

    it("closes the form of a location when it is saved", () => {
        const open = update(
            signedIn({ locations: places }),
            Message.ClickedEditLocation({ id: "fra" }),
        ).model;
        expect(open.editing).toBe("location:fra");
        const saved = Message.SucceededMutation({ op: "saveLocation", scope: "form:locationEdit" });
        const { model } = update(open, saved);
        expect(model.editing).toBeNull();
        expect(model.fields["location.edit.name"]).toBeUndefined();
        // Another form may be open by the time of the answer.
        expect(update({ ...open, editing: "a" }, saved).model.editing).toBe("a");
        const adding = { ...open, fields: { ...open.fields, "location.new.name": "Mumbai" } };
        expect(update(adding, saved).model.fields).toEqual({ "location.new.name": "Mumbai" });
        const made = Message.CreatedLocation({ name: "Mumbai", command: "x" });
        expect(update(adding, made).model.fields).toEqual(open.fields);
        const settings = { op: "updateMonitor", scope: "form:settings" };
        expect(update(open, Message.SucceededMutation(settings)).model.editing).toBe(
            "location:fra",
        );
        const saving = signedIn({ locations: places, busy: ["form:locationEdit"] });
        expect(update(saving, Message.ClickedEditLocation({ id: "fra" })).model.editing).toBeNull();
    });

    it("never calls a monitor that nothing checks up", () => {
        const lost = monitor("a", { unchecked: true });
        expect(statusOf(lost)).toEqual({ tone: "warn", label: "Not checked" });
        expect(statusOf({ ...lost, state: "down" }).label).toBe("Down");
        expect(summarize([lost, monitor("b")])).toEqual({
            tone: "warn",
            text: "1 monitor is not checked",
        });
        expect(stats([lost, monitor("b")]).up).toBe(1);
        expect(bucketOf(lost)).toBe("unchecked");
    });

    it("knows an address that no other machine can call", () => {
        for (const url of ["http://localhost:8080", "http://127.0.0.1", "http://[::1]:80"])
            expect(isLocalUrl(url)).toBe(true);
        for (const url of ["https://uptime.example.com", "http://192.168.1.5:8080", "", "x"])
            expect(isLocalUrl(url)).toBe(false);
    });

    it("says on the monitor where the check broke and when, and does not count it as down", () => {
        const at = Date.UTC(2026, 11, 25, 12);
        const broken = [{ id: "fra", name: "Frankfurt", at }];
        const shown = (extra: Partial<MonitorView>) => {
            const m = monitor("a", { locationIds: ["server", "fra"], broken, ...extra });
            const route = AppRoute.Monitor({ id: "a" });
            const model = { ...signedIn({ monitors: [m], locations: places }), route };
            return { m, page: JSON.stringify(monitorPage(Html.inertHtml as never, model, "a")) };
        };
        const { m, page } = shown({});
        expect(page).toContain(`The check broke at Frankfurt (${dateTime(at)}).`);
        expect(statusOf(m).label).toBe("Up");
        expect(shown({ broken: [] }).page).not.toContain("The check broke");
        expect(shown({ paused: true }).page).not.toContain("The check broke");
    });

    it("says when too few locations answered, and does not count the monitor as down", () => {
        const open = monitor("a", { undecided: true });
        expect(statusOf(open)).toEqual({ tone: "warn", label: "Too few answers" });
        expect(statusOf({ ...open, state: "down" }).label).toBe("Down");
        expect(summarize([open, monitor("b")]).text).toBe(
            "Too few locations answered for 1 monitor",
        );
        expect(stats([open]).down).toBe(0);
    });

    it("shows the command of a new location once, and forgets it on the way out", () => {
        const made = update(
            signedIn({ route: AppRoute.Settings({ tab: "locations" }), creating: "location" }),
            Message.CreatedLocation({ name: "Frankfurt", command: "docker run" }),
        ).model;
        expect(made).toMatchObject({ creating: null, newLocation: { command: "docker run" } });
        const left = update(made, Message.ChangedUrl({ url: url("/settings/team") })).model;
        expect(left.newLocation).toBeNull();
    });
});
