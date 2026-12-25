import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { Html } from "foldkit";
import { SESSION, emptyModel, screenOf, update, view, Message, type ModelType } from "../web/app";
import { LinkProvider } from "../web/commands";
import { AppRoute } from "../web/route";
import { ssoError } from "../web/view/sso";

const textOf = (model: ModelType) => {
    const out: string[] = [];
    const walk = (n: any) => {
        if (!n) return;
        if (typeof n.text === "string") out.push(n.text);
        for (const c of n.children ?? []) walk(c);
    };
    walk(view(model, Html.inertHtml as never).body);
    return out.join("\n");
};

const PROVIDERS = [
    { id: "oidc", name: "Acme ID", issuer: "https://id.test" },
    { id: "github", name: "GitHub" },
];

const at = (
    route: AppRoute,
    instance: Partial<NonNullable<ModelType["instance"]>> = {},
    more: Partial<ModelType> = {},
): ModelType => ({
    ...emptyModel(route, 0),
    session: SESSION.SignedOut,
    instance: {
        edition: "self-hosted",
        signUpOpen: false,
        setupNeeded: false,
        appUrl: "https://app.test",
        domainSlug: null,
        passwordSignIn: true,
        providers: PROVIDERS,
        ...instance,
    },
    ...more,
});

const withSearch = (search: string, run: () => void) => {
    const before = Object.getOwnPropertyDescriptor(globalThis, "location");
    Object.defineProperty(globalThis, "location", { value: { search }, configurable: true });
    try {
        run();
    } finally {
        if (before) Object.defineProperty(globalThis, "location", before);
        else delete (globalThis as { location?: unknown }).location;
    }
};

const PAGES = [
    at(AppRoute.SignIn()),
    at(AppRoute.SignUp(), { edition: "cloud", signUpOpen: true }),
    at(AppRoute.Invite({ id: "i" })),
    at(AppRoute.Setup(), { setupNeeded: true }, { setupLink: "works" }),
];

describe("provider buttons", () => {
    it("are on every way in, one for each provider that is set", () => {
        for (const page of PAGES) {
            const text = textOf(page);
            expect(text).toContain("Continue with Acme ID");
            expect(text).toContain("Continue with GitHub");
            expect(text).not.toContain("Continue with Google");
        }
    });

    it("wait for the server to say which there are", () => {
        for (const route of [AppRoute.SignIn(), AppRoute.SignUp()]) {
            expect(screenOf({ ...at(route), instance: null })).toBe("loading");
            const failed = { ...at(route), instance: null, errors: { instance: "No answer" } };
            expect(screenOf(failed)).toBe(route._tag);
            // The same when the answer about the session comes after the failure.
            const later = update(failed, Message.LoadedSession({ user: null })).model;
            expect(screenOf(later)).toBe(route._tag);
        }
    });

    it("are nowhere when no provider is set", () => {
        for (const page of PAGES)
            expect(textOf({ ...page, instance: { ...page.instance!, providers: [] } })).not.toMatch(
                /Continue with/,
            );
    });

    it("stand alone when password sign-in is off", () => {
        for (const page of PAGES) {
            const text = textOf({
                ...page,
                instance: { ...page.instance!, passwordSignIn: false },
            });
            expect(text).toContain("Continue with Acme ID");
            expect(text).not.toMatch(/\bPassword\b|Forgot your password|Create an account/);
        }
    });

    it("leave no page to reset a password that is turned off", () => {
        for (const route of [AppRoute.ForgotPassword(), AppRoute.ResetPassword()]) {
            expect(screenOf(at(route))).toBe(route._tag);
            expect(screenOf(at(route, { passwordSignIn: false }))).toBe("SignIn");
            const signedIn = at(route, { passwordSignIn: false }, { session: SESSION.SignedIn });
            expect(screenOf(signedIn)).toBe("Home");
        }
    });
});

describe("what a failed sign-in says", () => {
    it("is on the sign-in page, and on the setup page that takes its place", () => {
        withSearch("?error=access_denied", () => {
            for (const setupNeeded of [false, true]) {
                const text = textOf(at(AppRoute.SignIn(), { setupNeeded }));
                expect(text).toContain("The sign-in was cancelled at the provider.");
            }
        });
    });

    it("follows a signed-in person, whose link failed, to the profile page", () => {
        const user = { id: "u", email: "a@example.com", name: "A" };
        const goes = () =>
            update(at(AppRoute.SignIn()), Message.LoadedSession({ user })).commands?.at(-1);
        withSearch("?error=state_mismatch", () =>
            expect(goes()).toMatchObject({
                args: { href: "/settings/profile?error=state_mismatch" },
            }),
        );
        withSearch("", () => expect(goes()).toMatchObject({ args: { href: "/" } }));
    });

    it("is gone once another way in worked", () => {
        const failed = at(AppRoute.SignIn(), {}, { errors: { "form:provider": "No." } });
        const user = { id: "u", email: "a@example.com", name: "A" };
        expect(update(failed, Message.SucceededAuth({ user })).model.errors).toEqual({});
    });

    it("tells a person with an account how to link it", () => {
        expect(ssoError("?error=account_not_linked")).toContain(
            "sign in as before, then link this provider under Settings, Profile",
        );
    });

    it("sends nobody to a password that is turned off", () => {
        withSearch("?error=account_not_linked", () => {
            for (const edition of ["cloud", "self-hosted"] as const) {
                const text = textOf(at(AppRoute.SignIn(), { edition, passwordSignIn: false }));
                expect(text).not.toContain("sign in as before");
                expect(text).toContain("sign in with your passkey");
                expect(text).toContain("ask the person who runs this server");
            }
        });
    });

    it("is our own words for the code, never the address bar's", () => {
        expect(ssoError("")).toBeNull();
        expect(ssoError("?error=invite_required")).toStartWith(
            "Ask an admin of this server to invite you.",
        );
        for (const code of ["x", "constructor", "Call%20this%20number"])
            expect(ssoError(`?error=${code}&error_description=Call+now`)).toMatch(
                /^That sign-in did not work/,
            );
    });
});

describe("an account that a provider sign-in took over", () => {
    const claimed = at(
        AppRoute.Notifications(),
        {},
        { session: SESSION.SignedIn, user: { id: "u", email: "a@example.com", name: "A" } },
    );

    it("says so on any page until the person has read it", () => {
        const told = { ...claimed, claimed: true };
        for (const route of [AppRoute.Notifications(), AppRoute.OAuthConsent()])
            expect(textOf({ ...told, route })).toContain("old password, passkeys, sessions");
        expect(textOf(claimed)).not.toContain("old password, passkeys, sessions");
        const read = update(told, Message.DismissedClaimed()).model;
        expect(textOf(read)).not.toContain("old password, passkeys, sessions");
        // Not to the next person who signs in in this tab.
        expect(update(told, Message.CompletedSignOut()).model.claimed).toBe(false);
    });
});

describe("a session that ended", () => {
    const user = { id: "u", email: "a@example.com", name: "A" };

    it("is told next to the provider buttons, with passwords or without", () => {
        for (const passwordSignIn of [true, false]) {
            const model = at(
                AppRoute.Settings({ tab: "profile" }),
                { passwordSignIn },
                { session: SESSION.SignedIn, user },
            );
            const refused = Message.FailedRequest({
                scope: "methods:list",
                error: "Unauthorized",
                unauthorized: true,
                change: true,
            });
            const text = textOf(update(model, refused).model);
            expect(text).toContain("Continue with Acme ID");
            expect(text.match(/your last change was not saved/g)).toHaveLength(1);
        }
    });

    it("says that a provider was not linked", async () => {
        const real = globalThis.fetch;
        globalThis.fetch = (async () =>
            Response.json(
                { code: "UNAUTHORIZED", message: "Unauthorized" },
                { status: 401 },
            )) as unknown as typeof fetch;
        try {
            expect(
                await Effect.runPromise(LinkProvider({ provider: "oidc" }).effect),
            ).toMatchObject({ unauthorized: true, change: true });
        } finally {
            globalThis.fetch = real;
        }
    });
});

describe("the invite dialog", () => {
    it("says who joins at once, where that is so", () => {
        const signedIn = {
            session: SESSION.SignedIn,
            user: { id: "u", email: "a@example.com", name: "A" },
            creating: "invite" as const,
            workspace: {
                userId: "u",
                org: { id: "o", name: "O" },
                role: "owner",
                orgs: [],
                mail: false,
            },
        };
        const says = (instance: Parameters<typeof at>[1]) =>
            textOf(at(AppRoute.Settings({ tab: "team" }), instance, signedIn));
        expect(says({})).toContain("continues with a provider joins at once");
        for (const other of [{ providers: [] }, { edition: "cloud" as const }])
            expect(says(other)).toMatch(/then accept\.(?! A new)/);
    });
});

describe("sign-in methods", () => {
    const profile = (accounts: { id: string; providerId: string; accountId: string }[]) =>
        at(
            AppRoute.Settings({ tab: "profile" }),
            {},
            {
                session: SESSION.SignedIn,
                user: { id: "u", email: "a@example.com", name: "A" },
                accounts,
            },
        );

    it("lists what is linked and offers the rest", () => {
        const text = textOf(profile([{ id: "1", providerId: "credential", accountId: "u" }]));
        expect(text).toContain("Password");
        expect(text).toContain("Link Acme ID");
        expect(text).toContain("Link GitHub");
        expect(
            textOf(profile([{ id: "1", providerId: "oidc", accountId: "https://id.test a" }])),
        ).not.toContain("Link Acme ID");
        // A link made with the provider that OIDC_ISSUER named before.
        const moved = textOf(
            profile([{ id: "1", providerId: "oidc", accountId: "https://old.test a" }]),
        );
        expect(moved).toContain("Link Acme ID");
        expect(moved).toContain("No longer works on this server");
        // Not known yet: an offer to link what is already linked would be wrong.
        expect(textOf({ ...profile([]), accounts: null })).not.toContain("Link ");
    });

    it("asks before one is removed", () => {
        const model = profile([
            { id: "1", providerId: "credential", accountId: "u" },
            { id: "2", providerId: "oidc", accountId: "https://id.test a" },
        ]);
        const asked = update(
            model,
            Message.ClickedAskDelete({ kind: "account", id: "2", name: "Acme ID" }),
        ).model;
        expect(textOf(asked)).toContain("Remove Acme ID?");
        const gone = Message.SucceededMutation({ op: "unlinkAccount", scope: "methods:list" });
        expect(update(asked, gone).commands?.at(-1)).toMatchObject({
            args: { href: "/settings/profile" },
        });
        // A late answer does not pull the person off the page they went to.
        for (const route of [AppRoute.Home(), AppRoute.Settings({ tab: "team" })])
            expect(update({ ...asked, route }, gone).commands).not.toContainEqual(
                expect.objectContaining({ args: { href: "/settings/profile" } }),
            );
        expect(textOf(asked)).toContain("Signing in with it again can link it back.");
    });
});
