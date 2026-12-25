import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
    account,
    invitation,
    member,
    oauthClient,
    oauthConsent,
    oauthRefreshToken,
    organization,
    passkey,
    session,
    user,
} from "../src/auth-schema";
import { bootstrapAdmin, issueSetupLink, linkDigest } from "../src/bootstrap";
import { setupLink, verification } from "../src/db-schema";
import { Mailer } from "../src/notify";
import { checkProvider, join as joinTeam, NO_SSO, ssoFromEnv } from "../src/sso";
import { signedQuery } from "../web/commands";
import { describeDatabase } from "./db";
import { expectStatus, open } from "./helpers";
import { CLIENT_ID, CLIENT_SECRET, oidcProvider } from "./oidc-provider";

const ORIGIN = "http://localhost:5179";
const PASSWORD = "correct horse battery";
const SETUP = "x-wakebird-setup";

// Each test starts an app, hashes a password and walks a few round trips to the provider.
setDefaultTimeout(30_000);

let idp: ReturnType<typeof oidcProvider>;
beforeAll(() => {
    idp = oidcProvider();
});
afterAll(async () => {
    await idp.server.stop(true);
});

const env = (more: Record<string, string> = {}) => ({
    OIDC_ISSUER: idp.url,
    OIDC_CLIENT_ID: CLIENT_ID,
    OIDC_CLIENT_SECRET: CLIENT_SECRET,
    ...more,
});

type Server = Awaited<ReturnType<typeof open>>;

let visitor = 0;
const ip = () => ({ "x-forwarded-for": `10.7.${++visitor >> 8}.${visitor & 255}` });
const cookiesOf = (response: Response) =>
    response.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .filter((c) => !c!.endsWith("="))
        .join("; ");

function signedInAs(claims: Record<string, unknown>) {
    idp.state.person = {
        sub: String(claims.email),
        email_verified: true,
        name: "Person",
        ...claims,
    };
    idp.state.forge = {};
    idp.state.idToken = true;
}

/** Sends a person to the provider. Gives back the callback the provider answers with. */
async function start(
    x: Server,
    body: Record<string, unknown> = {},
    headers: Record<string, string> = {},
    path = "/api/auth/sign-in/social",
) {
    const started = await x.send(
        path,
        "POST",
        { provider: "oidc", callbackURL: "/", errorCallbackURL: "/signin", ...body },
        { ...ip(), ...headers },
    );
    await expectStatus(started, 200);
    const { url } = (await started.json()) as { url: string };
    const answered = await fetch(url, { redirect: "manual" });
    const callback = new URL(answered.headers.get("location")!);
    return {
        authorize: new URL(url),
        callback,
        cookie: [headers.cookie, cookiesOf(started)].filter(Boolean).join("; "),
    };
}

async function finish(x: Server, callback: URL, cookie: string) {
    const response = await x.send(callback.pathname + callback.search, "GET", undefined, {
        ...ip(),
        cookie,
        // As a browser arrives from the provider.
        "sec-fetch-mode": "navigate",
    });
    const location = new URL(
        response.headers.get("location") ?? "/no-redirect?error=no_redirect",
        ORIGIN,
    );
    const made = cookiesOf(response);
    const session = (await (
        await x.send("/api/auth/get-session", "GET", undefined, { ...ip(), cookie: made })
    ).json()) as { user: { id: string; email: string } } | null;
    return {
        location,
        error: location.searchParams.get("error"),
        cookie: made,
        user: session?.user ?? null,
    };
}

/** The whole round trip for whoever `claims` says. */
async function signIn(
    x: Server,
    claims: Record<string, unknown>,
    body: Record<string, unknown> = {},
    headers: Record<string, string> = {},
) {
    signedInAs(claims);
    const { callback, cookie } = await start(x, body, headers);
    return finish(x, callback, cookie);
}

/** Links a provider on the profile page, signed in with `cookie`. */
async function link(x: Server, cookie: string, claims: Record<string, unknown>) {
    signedInAs(claims);
    const flow = await start(
        x,
        { callbackURL: "/settings/profile", errorCallbackURL: "/settings/profile" },
        { cookie },
        "/api/auth/link-social",
    );
    return finish(x, flow.callback, flow.cookie);
}

/** A sign-in with GitHub, which answers as told here. */
async function gitHubSignIn(x: Server, email: string, verified: boolean) {
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url === "https://github.com/login/oauth/access_token")
            return Response.json({ access_token: "gh-token", token_type: "bearer" });
        if (url === "https://api.github.com/user")
            return Response.json({ id: 7, login: "someone", email: null });
        if (url === "https://api.github.com/user/emails")
            return Response.json([{ email, primary: true, verified }]);
        return real(input, init);
    }) as typeof fetch;
    try {
        const started = await x.send(
            "/api/auth/sign-in/social",
            "POST",
            { provider: "github", callbackURL: "/", errorCallbackURL: "/signin" },
            ip(),
        );
        const url = new URL(((await started.json()) as { url: string }).url);
        expect(url.host).toBe("github.com");
        expect(url.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/callback/github`);
        expect(url.searchParams.get("code_challenge_method")).toBe("S256");
        const callback = new URL(`${ORIGIN}/api/auth/callback/github`);
        callback.searchParams.set("code", "c");
        callback.searchParams.set("state", url.searchParams.get("state")!);
        return await finish(x, callback, cookiesOf(started));
    } finally {
        globalThis.fetch = real;
    }
}

/** A self-hosted server with its owner. */
async function server(more: Record<string, string> = {}) {
    const sso = ssoFromEnv(env(more));
    const x = await open({
        edition: "self-hosted",
        sso,
        // Enough for requests that run at the same time.
        maxConnections: 6,
    });
    const db = x.db as any;
    await bootstrapAdmin(x.auth, db, {
        ADMIN_EMAIL: "admin@example.com",
        ADMIN_PASSWORD: PASSWORD,
    });
    const [team] = await db.select().from(organization);
    const [owner] = await db.select().from(user);
    const prove = (userId: string) =>
        db.update(user).set({ emailVerified: true }).where(eq(user.id, userId));
    let n = 0;
    const invite = async (email: string, role = "member", expiresIn = 3600_000) => {
        const id = `invite-${++n}`;
        await db.insert(invitation).values({
            id,
            organizationId: team.id,
            email,
            role,
            status: "pending",
            expiresAt: new Date(Date.now() + expiresIn),
            inviterId: owner.id,
        });
        return id;
    };
    const users = async () => (await x.rows(user)) as { id: string; email: string }[];
    const accountsOf = async (userId: string) =>
        (await db.select().from(account).where(eq(account.userId, userId))) as {
            id: string;
            providerId: string;
            accountId: string;
        }[];
    const teamsOf = async (userId: string) =>
        (await db.select().from(member).where(eq(member.userId, userId))) as {
            organizationId: string;
            role: string;
        }[];
    return { x, db, sso, team, owner, prove, invite, users, accountsOf, teamsOf };
}

describe("sign-in settings", () => {
    it("stops the start on a provider with half its settings", () => {
        for (const [set, missing] of [
            [{ OIDC_ISSUER: "https://id.test" }, "OIDC_CLIENT_ID and OIDC_CLIENT_SECRET"],
            [{ OIDC_NAME: "Acme" }, "OIDC_ISSUER"],
            [{ OIDC_TRUST_EMAIL: "1" }, "OIDC_ISSUER"],
            [{ GOOGLE_CLIENT_ID: "a" }, "GOOGLE_CLIENT_SECRET"],
            [{ GITHUB_CLIENT_SECRET: "a" }, "GITHUB_CLIENT_ID"],
        ] as const)
            expect(() => ssoFromEnv(set)).toThrow(missing);
    });

    it("refuses settings that would lock everyone out or let too many in", () => {
        expect(() => ssoFromEnv({ PASSWORD_SIGN_IN: "off" })).toThrow("nobody could sign in");
        expect(() => ssoFromEnv({ PASSWORD_SIGN_IN: "false" })).toThrow("on or off");
        expect(() => ssoFromEnv({ SSO_DEFAULT_ROLE: "owner" })).toThrow("member or admin");
        for (const domain of ["*.example.com", "a@example.com", "com", "https://example.com"])
            expect(() => ssoFromEnv({ SSO_ALLOWED_DOMAINS: domain })).toThrow("plain domains");
        expect(() =>
            ssoFromEnv({
                OIDC_ISSUER: "id.test",
                OIDC_CLIENT_ID: "a",
                OIDC_CLIENT_SECRET: "b",
            }),
        ).toThrow("https://");
    });

    it("reads an empty value as unset, and tidies the rest", () => {
        expect(ssoFromEnv({ OIDC_ISSUER: "", GOOGLE_CLIENT_ID: " " })).toEqual({
            passwordSignIn: true,
            allowedDomains: [],
            defaultRole: "member",
            google: undefined,
            github: undefined,
        });
        const sso = ssoFromEnv({
            OIDC_ISSUER: "https://id.test/realms/a/.well-known/openid-configuration",
            OIDC_CLIENT_ID: "a",
            OIDC_CLIENT_SECRET: "b",
            OIDC_SCOPES: "email,groups,",
            SSO_ALLOWED_DOMAINS: " Example.com, @example.org ",
        });
        expect(sso.oidc).toMatchObject({
            issuer: "https://id.test/realms/a",
            name: "SSO",
            scopes: ["openid", "email", "groups"],
            trustEmail: false,
        });
        expect(sso.allowedDomains).toEqual(["example.com", "example.org"]);
    });
});

describeDatabase("sign-in with a provider", () => {
    it("tells the page which providers there are, and no secrets", async () => {
        const { x } = await server({
            OIDC_NAME: "Acme ID",
            GITHUB_CLIENT_ID: "gh",
            GITHUB_CLIENT_SECRET: "gh-secret",
        });
        const text = await (await x.send("/api/uptime/instance", "GET")).text();
        expect(JSON.parse(text)).toMatchObject({
            passwordSignIn: true,
            providers: [
                { id: "oidc", name: "Acme ID" },
                { id: "github", name: "GitHub" },
            ],
        });
        expect(text).not.toContain("secret");
    });

    it("sends state, a nonce and a PKCE challenge, and comes back to this server", async () => {
        const { x } = await server();
        signedInAs({ email: "a@example.com" });
        const { authorize } = await start(x);
        const query = authorize.searchParams;
        expect(query.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/callback/oidc`);
        expect(query.get("code_challenge_method")).toBe("S256");
        expect(query.get("code_challenge")).toHaveLength(43);
        expect(query.get("state")!.length).toBeGreaterThan(20);
        expect(query.get("nonce")!.length).toBeGreaterThan(20);
        expect(query.get("scope")!.split(" ")).toContain("openid");
    });

    it("lets an invited person in with the invited role, whatever the capitals", async () => {
        const s = await server();
        await s.invite("Bob@Example.com", "admin");
        const bob = await signIn(s.x, { email: "BOB@EXAMPLE.COM" });
        expect(bob.error).toBeNull();
        expect(bob.location.pathname).toBe("/");
        expect(bob.user?.email).toBe("bob@example.com");
        expect(await s.teamsOf(bob.user!.id)).toMatchObject([
            { organizationId: s.team.id, role: "admin" },
        ]);
        expect(await s.db.select().from(invitation)).toMatchObject([{ status: "accepted" }]);
        await expectStatus(
            await s.x.send("/api/uptime/overview", "GET", undefined, { cookie: bob.cookie }),
            200,
        );
        const [linked] = await s.accountsOf(bob.user!.id);
        expect(linked).toMatchObject({
            providerId: "oidc",
            accountId: `${idp.url} BOB@EXAMPLE.COM`,
        });

        const again = await signIn(s.x, { email: "bob@example.com", sub: "BOB@EXAMPLE.COM" });
        expect(again.user?.id).toBe(bob.user!.id);
        expect(await s.users()).toHaveLength(2);
    });

    it("turns away anyone who is not invited, and leaves nothing behind", async () => {
        const s = await server();
        await s.invite("late@example.com", "member", -1000);
        for (const email of ["eve@example.com", "late@example.com"]) {
            const answer = await signIn(s.x, { email });
            expect(answer.error).toBe("invite_required");
            expect(answer.location.pathname).toBe("/signin");
            expect(answer.user).toBeNull();
        }
        expect(await s.users()).toHaveLength(1);
        expect(await s.x.rows(account)).toHaveLength(1);
    });

    it("lets an allowed domain join the first team, and no look-alike", async () => {
        const s = await server({
            SSO_ALLOWED_DOMAINS: "example.org",
            SSO_DEFAULT_ROLE: "admin",
        });
        for (const email of [
            "eve@evil-example.org",
            "eve@sub.example.org",
            "eve@example.org.evil.test",
            "eve@example.com",
            "example.org@evil.test",
        ]) {
            expect((await signIn(s.x, { email })).error).toBe("invite_required");
        }
        expect(await s.users()).toHaveLength(1);

        const dee = await signIn(s.x, { email: "Dee@Example.ORG", name: "\0" });
        expect(dee.error).toBeNull();
        expect((await s.users()).find((u) => u.id === dee.user!.id)).toMatchObject({ name: "Dee" });
        expect(await s.teamsOf(dee.user!.id)).toMatchObject([
            { organizationId: s.team.id, role: "admin" },
        ]);
    });

    it("leaves no account behind when joining the team fails, so the next try works", async () => {
        const s = await server();
        await s.invite("bob@example.com");
        await s.db.execute(
            sql`create function refuse_member() returns trigger language plpgsql as $$ begin raise exception 'crash'; end $$`,
        );
        try {
            await s.db.execute(
                sql`create trigger refuse_member before insert on member for each row execute function refuse_member()`,
            );
            signedInAs({ email: "bob@example.com" });
            const { callback, cookie } = await start(s.x);
            const answer = await s.x.send(callback.pathname + callback.search, "GET", undefined, {
                ...ip(),
                cookie,
            });
            expect(cookiesOf(answer)).not.toContain("session_token");
            expect(await s.users()).toHaveLength(1);
        } finally {
            await s.db.execute(sql`drop function refuse_member() cascade`);
        }
        const bob = await signIn(s.x, { email: "bob@example.com" });
        expect(await s.teamsOf(bob.user!.id)).toHaveLength(1);
    });

    it("does not let in a person whose invitation is cancelled while they sign in", async () => {
        const s = await server();
        const id = await s.invite("bob@example.com");
        const [bob] = await s.db
            .insert(user)
            .values({
                id: "bob",
                name: "Bob",
                email: "bob@example.com",
                createdAt: new Date(),
                updatedAt: new Date(),
            })
            .returning();
        // The invitation is read as pending, and cancelled before the membership is written.
        const late = new Proxy(s.db, {
            get: (db, key) =>
                key !== "transaction"
                    ? Reflect.get(db, key).bind(db)
                    : async (run: unknown) => {
                          await db.update(invitation).set({ status: "canceled" });
                          return db.transaction(run);
                      },
        });
        await expect(joinTeam(late, NO_SSO, bob.id, bob.email)).rejects.toThrow(
            "invitation is gone",
        );
        expect(await s.teamsOf(bob.id)).toHaveLength(0);
        expect(await s.db.select().from(invitation).where(eq(invitation.id, id))).toMatchObject([
            { status: "canceled" },
        ]);
    });

    it("ends an invitation whose sender could not send it now", async () => {
        const s = await server({ SSO_ALLOWED_DOMAINS: "example.org" });
        await s.invite("sender@example.com", "owner");
        const kim = await signIn(s.x, { email: "sender@example.com" });
        const from = async (email: string, role: string) => {
            const id = await s.invite(email, role);
            await s.db
                .update(invitation)
                .set({ inviterId: kim.user!.id })
                .where(eq(invitation.id, id));
        };
        const setRole = (role: string) =>
            s.db.update(member).set({ role }).where(eq(member.userId, kim.user!.id));
        const roleOf = async (email: string) => {
            const { error, user } = await signIn(s.x, { email });
            return error ?? (await s.teamsOf(user!.id))[0]?.role;
        };

        await from("a@example.com", "owner");
        expect(await roleOf("a@example.com")).toBe("owner");
        // Changed in the database, so that nothing but the sign-in itself can notice.
        await from("b@example.com", "owner");
        await from("c@example.com", "member");
        await setRole("admin");
        expect(await roleOf("b@example.com")).toBe("invite_required");
        expect(await roleOf("c@example.com")).toBe("member");
        await from("d@example.com", "member");
        await from("e@example.org", "owner");
        await setRole("member");
        expect(await roleOf("d@example.com")).toBe("invite_required");
        // The domain still lets this one in, with the role of the domain.
        expect(await roleOf("e@example.org")).toBe("member");
        await from("f@example.com", "admin");
        await s.db.delete(member).where(eq(member.userId, kim.user!.id));
        expect(await roleOf("f@example.com")).toBe("invite_required");
        expect((await s.users()).map((u) => u.email)).not.toContain("f@example.com");
    });

    it("does not let in a person whose inviter loses the right while they sign in", async () => {
        const s = await server();
        await s.invite("bob@example.com", "owner");
        const at = { createdAt: new Date(), updatedAt: new Date() };
        await s.db.insert(user).values({ id: "bob", name: "Bob", email: "bob@example.com", ...at });
        // The invitation is read as good, and its sender is demoted before the membership is written.
        const late = new Proxy(s.db, {
            get: (db, key) =>
                key !== "transaction"
                    ? Reflect.get(db, key).bind(db)
                    : async (run: unknown) => {
                          await db.update(member).set({ role: "admin" });
                          return db.transaction(run);
                      },
        });
        await expect(joinTeam(late, NO_SSO, "bob", "bob@example.com")).rejects.toThrow(
            "invitation is gone",
        );
        expect(await s.teamsOf("bob")).toHaveLength(0);
    });

    it("says that a provider is not set up, and does not call it silent", async () => {
        const s = await server();
        const admin = await s.x.signIn("admin@example.com", PASSWORD);
        for (const [path, headers] of [
            ["/api/auth/sign-in/social", ip()],
            ["/api/auth/link-social", { cookie: admin.cookie }],
        ] as const) {
            const answer = await s.x.send(path, "POST", { provider: "google" }, headers);
            await expectStatus(answer, 400);
            expect(await answer.json()).toMatchObject({
                message: "This sign-in provider is not set up on this server",
            });
        }
    });

    it("does not put a removed person back on the team", async () => {
        const s = await server({ SSO_ALLOWED_DOMAINS: "example.org" });
        const dee = await signIn(s.x, { email: "dee@example.org" });
        await s.db.delete(member).where(eq(member.userId, dee.user!.id));
        const back = await signIn(s.x, { email: "dee@example.org" });
        expect(back.user?.id).toBe(dee.user!.id);
        expect(await s.teamsOf(dee.user!.id)).toHaveLength(0);
        await expectStatus(
            await s.x.send("/api/uptime/overview", "GET", undefined, { cookie: back.cookie }),
            403,
        );
    });

    it("makes no account on an address the provider has not verified", async () => {
        const s = await server({ SSO_ALLOWED_DOMAINS: "example.org" });
        await s.invite("bob@example.com");
        for (const claims of [
            { email: "bob@example.com", email_verified: false },
            { email: "bob@example.com", email_verified: undefined },
            { email: "dee@example.org", email_verified: "false" },
            { email: "dee@example.org", email_verified: null },
        ]) {
            const answer = await signIn(s.x, claims);
            expect(answer.error).toBe("account_not_linked");
            expect(answer.user).toBeNull();
        }
        expect(await s.users()).toHaveLength(1);
    });

    it("trusts a missing claim only when told to, and never a false one", async () => {
        const s = await server({ OIDC_TRUST_EMAIL: "1", SSO_ALLOWED_DOMAINS: "example.org" });
        expect(
            (await signIn(s.x, { email: "no@example.org", email_verified: false })).user,
        ).toBeNull();
        const dee = await signIn(s.x, { email: "dee@example.org", email_verified: undefined });
        expect(dee.error).toBeNull();
        await s.prove(s.owner.id);
        const admin = await signIn(s.x, { email: "admin@example.com", email_verified: undefined });
        expect(admin.user?.id).toBe(s.owner.id);
    });

    it("links to an account whose address is verified too, which keeps its password", async () => {
        const s = await server();
        await s.prove(s.owner.id);
        const admin = await signIn(s.x, { email: "ADMIN@example.com", sub: "admin-sub" });
        expect(admin.error).toBeNull();
        expect(admin.user?.id).toBe(s.owner.id);
        expect((await s.accountsOf(s.owner.id)).map((a) => a.providerId).sort()).toEqual([
            "credential",
            "oidc",
        ]);
        await s.x.signIn("admin@example.com", PASSWORD);
    });

    it("never links on an unverified address", async () => {
        const s = await server();
        await s.prove(s.owner.id);
        for (const email_verified of [false, undefined]) {
            const answer = await signIn(s.x, { email: "admin@example.com", email_verified });
            expect(answer.error).toBe("account_not_linked");
            expect(answer.user).toBeNull();
        }
        expect((await s.accountsOf(s.owner.id)).map((a) => a.providerId)).toEqual(["credential"]);
    });

    it("does not link to an account someone made with another person's address", async () => {
        const s = await server();
        await s.invite("victim@example.com");
        // A stranger who only knows the address signs up first, with a password of their own.
        const planted = await s.x.signUp("victim@example.com");
        const victim = await signIn(s.x, { email: "victim@example.com" });
        expect(victim.error).toBe("account_not_linked");
        expect(victim.user).toBeNull();
        expect((await s.accountsOf(planted.id)).map((a) => a.providerId)).toEqual(["credential"]);
        expect(await s.teamsOf(planted.id)).toHaveLength(0);
    });

    it("shows the id of an invitation to no one who could misuse it", async () => {
        const s = await server({ SSO_ALLOWED_DOMAINS: "example.org" });
        const id = await s.invite("victim@example.com", "admin");
        const org = `organizationId=${s.team.id}`;
        const seen = async (cookie: string) => {
            const answers = [];
            for (const path of [
                `organization/list-invitations?${org}`,
                `organization/get-full-organization?${org}`,
                "organization/list-user-invitations",
                `organization/get-invitation?id=${id}`,
            ])
                answers.push(
                    await (
                        await s.x.send(`/api/auth/${path}`, "GET", undefined, { cookie })
                    ).text(),
                );
            return answers.join("\n");
        };
        const colleague = await signIn(s.x, { email: "dee@example.org" });
        expect(await s.teamsOf(colleague.user!.id)).toMatchObject([{ role: "member" }]);
        expect(await seen(colleague.cookie)).not.toContain(id);
        const admin = await s.x.signIn("admin@example.com", PASSWORD);
        expect(await seen(admin.cookie)).toContain(id);
        // Someone who made an account with the invited address first, and knows no id.
        const planted = await s.x.signUp("victim@example.com");
        const list = await planted.raw("/api/auth/organization/list-user-invitations");
        await expectStatus(list, 403);
    });

    it("refuses a token that is not the one this sign-in asked for", async () => {
        const s = await server({ SSO_ALLOWED_DOMAINS: "example.org" });
        const claims = { email: "dee@example.org" };
        const forged: [Record<string, unknown>, boolean][] = [
            [{ nonce: "another" }, true],
            [{ nonce: undefined }, true],
            [{ aud: "another-client" }, true],
            [{ iss: "https://evil.test" }, true],
            [{ exp: 1 }, true],
            // No ID token at all: userinfo alone is not enough.
            [{}, false],
        ];
        for (const [forge, idToken] of forged) {
            signedInAs(claims);
            const { callback, cookie } = await start(s.x);
            idp.state.forge = forge;
            idp.state.idToken = idToken;
            const answer = await finish(s.x, callback, cookie);
            expect(answer.error).toBe("unable_to_get_user_info");
            expect(answer.user).toBeNull();
        }
        expect(await s.users()).toHaveLength(1);
    });

    it("refuses a wrong state, a callback from another browser and a replay", async () => {
        const s = await server({ SSO_ALLOWED_DOMAINS: "example.org" });
        signedInAs({ email: "dee@example.org" });
        const first = await start(s.x);
        const wrong = new URL(first.callback);
        wrong.searchParams.set("state", "a".repeat(32));
        expect((await finish(s.x, wrong, first.cookie)).error).toBe("state_mismatch");
        const elsewhere = await finish(s.x, first.callback, "");
        expect(elsewhere.error).toBe("state_mismatch");
        expect(elsewhere.user).toBeNull();
        expect(await s.users()).toHaveLength(1);

        const second = await start(s.x);
        expect((await finish(s.x, second.callback, second.cookie)).user).not.toBeNull();
        const replay = await finish(s.x, second.callback, second.cookie);
        expect(replay.error).toBe("state_mismatch");
        expect(replay.user).toBeNull();
    });

    it("takes no ID token posted straight to it", async () => {
        const s = await server();
        const posted = await s.x.send(
            "/api/auth/sign-in/social",
            "POST",
            { provider: "oidc", idToken: { token: "a.b.c" } },
            ip(),
        );
        await expectStatus(posted, 403);
        const admin = await s.x.signIn("admin@example.com", PASSWORD);
        await expectStatus(
            await admin.raw("/api/auth/link-social", {
                provider: "oidc",
                idToken: { token: "a.b.c" },
            }),
            403,
        );
    });

    it("redirects only to this server", async () => {
        const s = await server();
        for (const key of ["callbackURL", "errorCallbackURL", "newUserCallbackURL"])
            for (const target of [
                "https://evil.test/",
                "//evil.test/",
                "/\\evil.test",
                "/..//evil.test",
                "/.//evil.test/a",
                "/a/..//evil.test",
            ]) {
                const answer = await s.x.send(
                    "/api/auth/sign-in/social",
                    "POST",
                    { provider: "oidc", callbackURL: "/", [key]: target },
                    ip(),
                );
                expect({ key, target, status: answer.status }).toEqual({
                    key,
                    target,
                    status: 403,
                });
            }
    });

    it("limits tries from one address", async () => {
        const s = await server();
        const from = ip();
        const statuses: number[] = [];
        for (let i = 0; i < 22; i++)
            statuses.push(
                (await s.x.send("/api/auth/sign-in/social", "POST", { provider: "oidc" }, from))
                    .status,
            );
        expect(statuses.at(-1)).toBe(429);
    });
});

describeDatabase("the first account with a provider", () => {
    async function fresh(more: Record<string, string> = {}) {
        const x = await open({ edition: "self-hosted", sso: ssoFromEnv(env(more)) });
        const lines: string[] = [];
        await issueSetupLink(x.db, ORIGIN, (line) => lines.push(line));
        const token = lines[0]!.split("#")[1]!;
        const nothingMade = async () => {
            for (const table of [user, account, organization, member])
                expect(await x.rows(table)).toHaveLength(0);
        };
        return { x, token, nothingMade };
    }

    it("makes the owner and the team, with no password, and spends the link", async () => {
        const { x, token } = await fresh();
        signedInAs({ email: "Ada@Example.com", name: "Ada" });
        const flow = await start(x, { additionalData: { team: " Ac\0me " } }, { [SETUP]: token });
        // What is kept for the way back holds a digest of the link, not the link.
        expect(JSON.stringify(await x.rows(verification))).not.toContain(token);
        const ada = await finish(x, flow.callback, flow.cookie);
        expect(ada.error).toBeNull();
        expect(ada.user?.email).toBe("ada@example.com");
        expect(await x.rows(organization)).toMatchObject([{ name: "Acme" }]);
        expect(await x.rows(member)).toMatchObject([{ role: "owner" }]);
        expect(await x.rows(user)).toMatchObject([{ name: "Ada", emailVerified: true }]);
        expect(await x.rows(account)).toMatchObject([{ providerId: "oidc" }]);
        expect(await x.rows(setupLink)).toHaveLength(0);
        await expectStatus(
            await x.send("/api/uptime/overview", "GET", undefined, { cookie: ada.cookie }),
            200,
        );
    });

    it("still needs the setup link", async () => {
        const { x, token, nothingMade } = await fresh({ SSO_ALLOWED_DOMAINS: "example.com" });
        for (const wrong of ["wrong", "a".repeat(43)])
            await expectStatus(
                await x.send(
                    "/api/auth/sign-in/social",
                    "POST",
                    { provider: "oidc" },
                    { ...ip(), [SETUP]: wrong },
                ),
                403,
            );
        const stranger = await signIn(x, { email: "eve@example.com" });
        expect(stranger.error).toBe("invite_required");
        // Values the browser sends along the flow are not the server's: a digest named there does nothing.
        const sneaky = await signIn(
            x,
            { email: "eve@example.com" },
            { additionalData: { serverContext: { setup: linkDigest(token) } } },
        );
        expect(sneaky.user).toBeNull();
        const unverified = await signIn(
            x,
            { email: "ada@example.com", email_verified: false },
            {},
            { [SETUP]: token },
        );
        expect(unverified.error).toBe("account_not_linked");
        // Refused tokens do not spend the link either.
        for (const [forge, idToken] of [
            [{ nonce: "another" }, true],
            [{}, false],
        ] as const) {
            signedInAs({ email: "ada@example.com" });
            const flow = await start(x, {}, { [SETUP]: token });
            idp.state.forge = forge;
            idp.state.idToken = idToken;
            expect((await finish(x, flow.callback, flow.cookie)).error).toBe(
                "unable_to_get_user_info",
            );
        }
        await nothingMade();
        const ada = await signIn(x, { email: "ada@example.com" }, {}, { [SETUP]: token });
        expect(ada.user).not.toBeNull();
    });

    it("keeps the link when the provider answers too late", async () => {
        const { x, token, nothingMade } = await fresh();
        signedInAs({ email: "ada@example.com" });
        const { callback, cookie } = await start(x, {}, { [SETUP]: token });
        idp.state.slow = 9_000;
        try {
            expect((await finish(x, callback, cookie)).error).toBe("provider_silent");
            await Bun.sleep(3_000);
        } finally {
            idp.state.slow = 0;
        }
        await nothingMade();
        const ada = await signIn(x, { email: "ada@example.com" }, {}, { [SETUP]: token });
        expect(ada.user).not.toBeNull();
    });

    it("lets exactly one of two people with the link become the owner", async () => {
        const { x, token } = await fresh();
        signedInAs({ email: "ada@example.com" });
        const ada = await start(x, {}, { [SETUP]: token });
        const eve = await start(x, {}, { [SETUP]: token });
        expect((await finish(x, ada.callback, ada.cookie)).user).not.toBeNull();
        signedInAs({ email: "eve@example.com" });
        const late = await finish(x, eve.callback, eve.cookie);
        expect(late.error).toBe("invite_required");
        expect(await x.rows(user)).toHaveLength(1);
        expect(await x.rows(member)).toHaveLength(1);
    });

    it("is not offered in the cloud edition", async () => {
        const x = await open({ edition: "cloud", sso: ssoFromEnv(env()) });
        const lines: string[] = [];
        await issueSetupLink(x.db, ORIGIN, (line) => lines.push(line));
        await expectStatus(
            await x.send(
                "/api/auth/sign-in/social",
                "POST",
                { provider: "oidc" },
                { ...ip(), [SETUP]: lines[0]!.split("#")[1]! },
            ),
            403,
        );
    });
});

describeDatabase("with password sign-in off", () => {
    it("refuses passwords and resets, and keeps passkeys and API keys", async () => {
        const s = await server({ PASSWORD_SIGN_IN: "off" });
        const body = { email: "admin@example.com", password: PASSWORD, name: "a" };
        for (const [path, sent] of [
            ["/api/auth/sign-in/email", body],
            ["/api/auth/sign-up/email", body],
            ["/api/auth/request-password-reset", { email: body.email }],
            ["/api/auth/reset-password", { token: "x", newPassword: PASSWORD }],
        ] as const)
            await expectStatus(await s.x.send(path, "POST", sent, ip()), 403);
        await expectStatus(
            await s.x.send("/api/auth/reset-password/some-token?callbackURL=/", "GET"),
            403,
        );
        expect(await (await s.x.send("/api/uptime/instance", "GET")).json()).toMatchObject({
            passwordSignIn: false,
        });

        const admin = await signIn(s.x, { email: "admin@example.com" });
        expect(admin.user?.id).toBe(s.owner.id);
        const cookie = { cookie: admin.cookie };
        await expectStatus(
            await s.x.send("/api/auth/passkey/generate-register-options", "GET", undefined, cookie),
            200,
        );
        const made = await s.x.send(
            "/api/uptime/create-api-key",
            "POST",
            { name: "k", access: "read" },
            cookie,
        );
        await expectStatus(made, 200);
        const { key } = (await made.json()) as { key: string };
        await expectStatus(
            await s.x.send("/api/v1/monitors", "GET", undefined, {
                authorization: `Bearer ${key}`,
            }),
            200,
        );
    });

    it("makes no first account with a password", async () => {
        const x = await open({
            edition: "self-hosted",
            sso: ssoFromEnv(env({ PASSWORD_SIGN_IN: "off" })),
        });
        const lines: string[] = [];
        await issueSetupLink(x.db, ORIGIN, (line) => lines.push(line));
        await expectStatus(
            await x.send(
                "/api/uptime/setup",
                "POST",
                { token: lines[0]!.split("#")[1], email: "a@example.com", password: PASSWORD },
                ip(),
            ),
            403,
        );
        expect(await x.rows(user)).toHaveLength(0);
    });
});

describeDatabase("linked sign-in methods", () => {
    const list = async (x: Server, cookie: string) =>
        (await (await x.send("/api/auth/list-accounts", "GET", undefined, { cookie })).json()) as {
            id: string;
            providerId: string;
        }[];
    const unlink = (x: Server, cookie: string, accountId: string) =>
        x.send("/api/auth/unlink-account", "POST", { accountId }, { cookie });

    it("links one and removes one, never the last", async () => {
        const s = await server();
        const admin = await s.x.signIn("admin@example.com", PASSWORD);
        expect((await link(s.x, admin.cookie, { email: "admin@example.com" })).error).toBeNull();
        const both = await list(s.x, admin.cookie);
        expect(both.map((a) => a.providerId).sort()).toEqual(["credential", "oidc"]);

        const password = both.find((a) => a.providerId === "credential")!;
        await expectStatus(await unlink(s.x, admin.cookie, password.id), 200);
        const [only] = await list(s.x, admin.cookie);
        await expectStatus(await unlink(s.x, admin.cookie, only!.id), 403);
        expect(await list(s.x, admin.cookie)).toHaveLength(1);
    });

    it("does not count a password that cannot be used", async () => {
        const s = await server({ PASSWORD_SIGN_IN: "off" });
        await s.prove(s.owner.id);
        const admin = await signIn(s.x, { email: "admin@example.com" });
        const accounts = await list(s.x, admin.cookie);
        expect(accounts).toHaveLength(2);
        const provider = accounts.find((a) => a.providerId === "oidc")!;
        await expectStatus(await unlink(s.x, admin.cookie, provider.id), 403);
    });

    it("links nothing for a session that ended, and says that it ended", async () => {
        const s = await server();
        const answer = await s.x.send("/api/auth/link-social", "POST", { provider: "oidc" }, ip());
        await expectStatus(answer, 401);
        expect(await answer.json()).toMatchObject({ code: "UNAUTHORIZED" });
    });

    it("links only a verified address that is this account's", async () => {
        const s = await server();
        const admin = await s.x.signIn("admin@example.com", PASSWORD);
        for (const claims of [
            { email: "other@example.com" },
            { email: "admin@example.com", email_verified: false },
        ])
            expect((await link(s.x, admin.cookie, claims)).error).not.toBeNull();
        expect(await s.accountsOf(s.owner.id)).toHaveLength(1);
        expect(await s.x.rows(user)).toMatchObject([{ emailVerified: false }]);
    });
});

describeDatabase("the cloud edition with providers", () => {
    it("keeps sign-up open, with a team of one's own, on verified addresses only", async () => {
        const x = await open({ edition: "cloud", sso: ssoFromEnv(env()) });
        const dee = await signIn(x, { email: "dee@anywhere.test" });
        expect(dee.error).toBeNull();
        expect(await x.rows(member)).toMatchObject([{ userId: dee.user!.id, role: "owner" }]);
        const no = await signIn(x, { email: "no@anywhere.test", email_verified: false });
        expect(no.error).toBe("account_not_linked");
        expect(await x.rows(user)).toHaveLength(1);
    });

    it("does not link to an account whose address nobody proved", async () => {
        const x = await open({ edition: "cloud", sso: ssoFromEnv(env()) });
        // Anyone can make this account: sign-up is open and nothing is verified.
        const planted = await x.signUp("victim@anywhere.test");
        const victim = await signIn(x, { email: "victim@anywhere.test" });
        expect(victim.error).toBe("account_not_linked");
        expect(victim.user).toBeNull();
        // A browser cannot pass itself off as a link the signed-in owner started.
        const forged = await signIn(
            x,
            { email: "victim@anywhere.test" },
            { additionalData: { link: { userId: planted.id, email: "victim@anywhere.test" } } },
        );
        expect(forged.error).toBe("account_not_linked");
        expect(forged.user).toBeNull();
        expect(await x.rows(account)).toMatchObject([{ userId: planted.id }]);
    });

    it("links by itself after a password reset, also when passwords are off again", async () => {
        const mails: { text: string }[] = [];
        const sso = ssoFromEnv(env({ PASSWORD_SIGN_IN: "off" }));
        const x = await open({
            edition: "cloud",
            sso,
            mailer: Layer.succeed(Mailer, {
                send: (mail) => Effect.sync(() => void mails.push(mail)),
            }),
        });
        sso.passwordSignIn = true;
        const pat = await x.signUp("pat@anywhere.test");
        sso.passwordSignIn = false;
        expect((await signIn(x, { email: "pat@anywhere.test" })).error).toBe("account_not_linked");

        // What the refusal tells Pat to do.
        sso.passwordSignIn = true;
        await x.send(
            "/api/auth/request-password-reset",
            "POST",
            { email: "pat@anywhere.test" },
            ip(),
        );
        const token = /reset-password\/([^?\s]+)/.exec(mails.at(-1)!.text)![1]!;
        const body = { token, newPassword: `${PASSWORD} 2` };
        await expectStatus(await x.send("/api/auth/reset-password", "POST", body, ip()), 200);
        sso.passwordSignIn = false;
        expect((await signIn(x, { email: "pat@anywhere.test" })).user?.id).toBe(pat.id);
    });
});

describeDatabase("an agent connecting after a provider sign-in", () => {
    it("comes back to the consent page", async () => {
        const s = await server();
        await s.prove(s.owner.id);
        const registered = await s.x.send(
            "/api/auth/oauth2/register",
            "POST",
            {
                client_name: "agent",
                redirect_uris: ["http://localhost:9999/callback"],
                token_endpoint_auth_method: "none",
            },
            ip(),
        );
        const { client_id } = (await registered.json()) as { client_id: string };
        const asked = new URLSearchParams({
            response_type: "code",
            client_id,
            redirect_uri: "http://localhost:9999/callback",
            scope: "monitors:read",
            state: "s",
            code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
            code_challenge_method: "S256",
            resource: `${ORIGIN}/mcp`,
        });
        const sent = await s.x.send(`/api/auth/oauth2/authorize?${asked}`, "GET", undefined, {
            accept: "text/html",
            ...ip(),
        });
        const signInPage = new URL(sent.headers.get("location")!, ORIGIN);
        expect(signInPage.pathname).toBe("/signin");

        // The first try is refused. The page it lands on still has the agent's request, signature and all.
        const query = signedQuery(signInPage.search)!;
        const refused = await signIn(
            s.x,
            { email: "eve@example.com" },
            { oauth_query: query, errorCallbackURL: `/signin?${query}` },
        );
        expect(refused.error).toBe("invite_required");
        const admin = await signIn(
            s.x,
            { email: "admin@example.com" },
            { oauth_query: signedQuery(refused.location.search) },
        );
        expect(admin.location.pathname).toBe("/oauth/consent");
        expect(admin.location.searchParams.get("client_id")).toBe(client_id);
        expect(admin.user?.id).toBe(s.owner.id);
    });
});

describeDatabase("GitHub", () => {
    it("takes the verified flag of the address from GitHub's list of them", async () => {
        const x = await open({
            edition: "self-hosted",
            sso: ssoFromEnv({ GITHUB_CLIENT_ID: "gh", GITHUB_CLIENT_SECRET: "gh-secret" }),
        });
        const db = x.db as any;
        await bootstrapAdmin(x.auth, db, {
            ADMIN_EMAIL: "admin@example.com",
            ADMIN_PASSWORD: PASSWORD,
        });
        await db.update(user).set({ emailVerified: true });
        const go = (verified: boolean) => gitHubSignIn(x, "admin@example.com", verified);
        expect((await go(false)).error).toBe("account_not_linked");
        const admin = await go(true);
        expect(admin.error).toBeNull();
        expect(admin.user?.email).toBe("admin@example.com");
    });
});

describeDatabase("a provider that takes the request and never answers", () => {
    const DISCOVERY = "/.well-known/openid-configuration";
    const within = async <T>(ms: number, run: Promise<T>): Promise<T | "too slow"> =>
        Promise.race([run, new Promise<"too slow">((r) => setTimeout(r, ms, "too slow"))]);

    it("stops nobody else, and works again by itself once it answers", async () => {
        idp.state.silent = [DISCOVERY];
        try {
            const x = await open({
                edition: "self-hosted",
                sso: ssoFromEnv(env({ GITHUB_CLIENT_ID: "gh", GITHUB_CLIENT_SECRET: "s" })),
            });
            const others = async () => {
                const session = await x.send("/api/auth/get-session", "GET", undefined, ip());
                const key = await x.send("/api/v1/monitors", "GET", undefined, {
                    authorization: "Bearer uk_none",
                });
                const wrong = { email: "a@example.com", password: PASSWORD };
                const password = await x.send("/api/auth/sign-in/email", "POST", wrong, ip());
                const github = await x.send(
                    "/api/auth/sign-in/social",
                    "POST",
                    { provider: "github" },
                    ip(),
                );
                return [session.status, key.status, password.status, github.status];
            };
            expect(await within(4_000, others())).toEqual([200, 401, 401, 200]);

            const pressed = x.send("/api/auth/sign-in/social", "POST", { provider: "oidc" }, ip());
            const answer = await within(12_000, pressed);
            if (answer === "too slow") throw new Error("the button hung");
            expect(answer.status).toBeGreaterThanOrEqual(400);
            expect(await answer.text()).toContain("does not answer");

            idp.state.silent = [];
            signedInAs({ email: "a@example.com" });
            expect((await start(x)).authorize.origin).toBe(idp.url);
        } finally {
            idp.state.silent = [];
        }
    });

    it("is named in the log once, at the start", async () => {
        const lines: string[] = [];
        await checkProvider(ssoFromEnv(env()), (line) => lines.push(line));
        await checkProvider(NO_SSO, (line) => lines.push(line));
        expect(lines).toEqual([]);
        await checkProvider(ssoFromEnv(env({ OIDC_ISSUER: `${idp.url}/none` })), (line) =>
            lines.push(line),
        );
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain(`${idp.url}/none/.well-known/openid-configuration`);
        expect(lines[0]).not.toContain(CLIENT_SECRET);
    });

    it("gives a person who is on the way back an answer", async () => {
        const s = await server({ SSO_ALLOWED_DOMAINS: "example.org" });
        for (const path of ["/token", "/jwks"]) {
            signedInAs({ email: "dee@example.org" });
            const { callback, cookie } = await start(s.x);
            idp.state.silent = [path];
            try {
                const answer = await within(12_000, finish(s.x, callback, cookie));
                if (answer === "too slow") throw new Error(`${path} hung`);
                expect(answer.location.pathname).toBe("/signin");
                expect(answer.error).not.toBeNull();
                expect(answer.user).toBeNull();
            } finally {
                idp.state.silent = [];
            }
        }
    });
});

describeDatabase("two requests at the same time", () => {
    it("link one provider once, and both browsers are signed in", async () => {
        const s = await server();
        for (let round = 0; round < 5; round++) {
            const email = `p${round}@example.com`;
            const [person] = await s.db
                .insert(user)
                .values({
                    id: `p${round}`,
                    name: "P",
                    email,
                    emailVerified: true,
                    createdAt: new Date(),
                    updatedAt: new Date(),
                })
                .returning();
            signedInAs({ email });
            const flows = [await start(s.x), await start(s.x), await start(s.x)];
            const answers = await Promise.all(flows.map((f) => finish(s.x, f.callback, f.cookie)));
            expect(answers.map((a) => a.error)).toEqual([null, null, null]);
            expect(await s.accountsOf(person.id)).toHaveLength(1);
            expect((await signIn(s.x, { email })).user?.id).toBe(person.id);
        }
    });

    it("make a new person once", async () => {
        const s = await server({ SSO_ALLOWED_DOMAINS: "example.org" });
        for (let round = 0; round < 5; round++) {
            const email = `n${round}@example.org`;
            signedInAs({ email });
            const flows = [await start(s.x), await start(s.x)];
            await Promise.all(flows.map((f) => finish(s.x, f.callback, f.cookie)));
            const again = await signIn(s.x, { email });
            expect(again.error).toBeNull();
            expect(await s.accountsOf(again.user!.id)).toHaveLength(1);
            expect(await s.teamsOf(again.user!.id)).toHaveLength(1);
        }
    });

    it("never remove both ways in", async () => {
        const s = await server();
        const admin = await s.x.signIn("admin@example.com", PASSWORD);
        for (let round = 0; round < 6; round++) {
            await s.db.delete(account).where(eq(account.userId, s.owner.id));
            const row = (providerId: string, accountId: string) => ({
                id: crypto.randomUUID(),
                userId: s.owner.id,
                providerId,
                accountId,
                createdAt: new Date(),
                updatedAt: new Date(),
            });
            const both = [row("credential", s.owner.id), row("oidc", `${idp.url} admin`)];
            await s.db.insert(account).values(both);
            const answers = await Promise.all(
                both.map(({ id }) => admin.raw("/api/auth/unlink-account", { accountId: id })),
            );
            expect(answers.map((a) => a.status).sort()).toEqual([200, 403]);
            expect(await s.accountsOf(s.owner.id)).toHaveLength(1);
        }
    });
});

describeDatabase("an account whose address was never proven", () => {
    /** An admin invites Carol, makes her account with a password of their own, and joins as her. */
    async function carol() {
        const on = await server();
        const id = await on.invite("carol@example.com");
        const planted = await on.x.signUp("carol@example.com");
        await planted.call("/api/auth/organization/accept-invitation", { invitationId: id });
        await on.db.insert(passkey).values({
            id: "planted",
            userId: planted.id,
            publicKey: "k",
            credentialID: "c",
            counter: 0,
            deviceType: "singleDevice",
            backedUp: false,
        });
        return { ...on, planted };
    }

    it("is not linked by itself while passwords are on", async () => {
        const s = await carol();
        const real = await signIn(s.x, { email: "carol@example.com" });
        expect(real.error).toBe("account_not_linked");
        expect(real.user).toBeNull();
        expect((await s.accountsOf(s.planted.id)).map((a) => a.providerId)).toEqual(["credential"]);
    });

    it("is proven by linking a provider, so turning passwords off takes nothing away", async () => {
        const s = await server({ GITHUB_CLIENT_ID: "gh", GITHUB_CLIENT_SECRET: "gh-secret" });
        const omar = await s.x.signIn("admin@example.com", PASSWORD);
        await s.db.insert(passkey).values({
            id: "omars",
            userId: s.owner.id,
            publicKey: "k",
            credentialID: "c",
            counter: 0,
            deviceType: "singleDevice",
            backedUp: false,
        });
        expect((await link(s.x, omar.cookie, { email: "admin@example.com" })).error).toBeNull();

        s.sso.passwordSignIn = false;
        const other = await gitHubSignIn(s.x, "admin@example.com", true);
        expect(other.user?.id).toBe(s.owner.id);
        expect(other.cookie).not.toContain("wakebird_claimed");
        expect((await s.accountsOf(s.owner.id)).map((a) => a.providerId).sort()).toEqual([
            "credential",
            "github",
            "oidc",
        ]);
        expect(await s.x.rows(passkey)).toHaveLength(1);
        await expectStatus(
            await s.x.send("/api/uptime/overview", "GET", undefined, { cookie: omar.cookie }),
            200,
        );
    });

    it("goes to the real person when passwords are off, and nothing old opens it", async () => {
        const s = await server({ PASSWORD_SIGN_IN: "off" });
        const at = { createdAt: new Date(), updatedAt: new Date() };
        const userId = "carol";
        await s.db
            .insert(user)
            .values({ id: userId, name: "Carol", email: "carol@example.com", ...at });
        await s.db.insert(account).values({
            id: "old-password",
            userId,
            providerId: "credential",
            accountId: userId,
            password: "hash",
            ...at,
        });
        await s.db.insert(member).values({
            id: "m",
            organizationId: s.team.id,
            userId,
            role: "admin",
            createdAt: new Date(),
        });
        const { internalAdapter } = await (s.x.auth as any).$context;
        const old = await internalAdapter.createSession(userId);
        await s.db.insert(passkey).values({
            id: "old-passkey",
            userId,
            publicKey: "k",
            credentialID: "c",
            counter: 0,
            deviceType: "singleDevice",
            backedUp: false,
        });
        await s.db
            .insert(oauthClient)
            .values({ id: "agent", clientId: "agent", redirectUris: [], ...at });
        await s.db.insert(oauthRefreshToken).values({
            id: "old-agent",
            token: "t",
            clientId: "agent",
            userId,
            scopes: ["monitors:read"],
            expiresAt: new Date(Date.now() + 3600_000),
            createdAt: new Date(),
        });
        const others = await s.accountsOf(s.owner.id);

        const { callback, cookie } = await (async () => {
            signedInAs({ email: "carol@example.com" });
            return start(s.x);
        })();
        const answer = await s.x.send(callback.pathname + callback.search, "GET", undefined, {
            ...ip(),
            cookie,
            "sec-fetch-mode": "navigate",
        });
        // The next page tells her, whichever it is.
        expect(cookiesOf(answer)).toContain("wakebird_claimed=1");
        expect((await s.accountsOf(userId)).map((a) => a.providerId)).toEqual(["oidc"]);
        const sessions = (await s.x.rows(session)) as { token: string }[];
        expect(sessions.map((row) => row.token)).not.toContain(old.token);
        expect(await s.x.rows(passkey)).toHaveLength(0);
        expect(await s.x.rows(oauthRefreshToken)).toHaveLength(0);
        // She keeps her place on the team, and nobody else lost anything.
        expect(await s.teamsOf(userId)).toMatchObject([{ role: "admin" }]);
        expect(await s.accountsOf(s.owner.id)).toEqual(others);

        const again = await signIn(s.x, { email: "carol@example.com" });
        expect(again.user?.id).toBe(userId);
        expect(again.cookie).not.toContain("wakebird_claimed");
    });

    it("is told once, and keeps the first session, when two browsers claim it", async () => {
        const s = await server({ PASSWORD_SIGN_IN: "off" });
        signedInAs({ email: "admin@example.com" });
        const flows = [await start(s.x), await start(s.x), await start(s.x)];
        const answers = await Promise.all(flows.map((f) => finish(s.x, f.callback, f.cookie)));
        expect(answers.map((a) => a.error)).toEqual([null, null, null]);
        for (const { cookie } of answers)
            await expectStatus(
                await s.x.send("/api/uptime/overview", "GET", undefined, { cookie }),
                200,
            );
        expect(answers.filter((a) => a.cookie.includes("wakebird_claimed=1"))).toHaveLength(1);
    });

    it("is not changed behind the person's back when the provider answers too late", async () => {
        const s = await server({ PASSWORD_SIGN_IN: "off" });
        signedInAs({ email: "admin@example.com" });
        const { callback, cookie } = await start(s.x);
        idp.state.slow = 9_000;
        try {
            expect((await finish(s.x, callback, cookie)).error).toBe("provider_silent");
            await Bun.sleep(3_000);
        } finally {
            idp.state.slow = 0;
        }
        expect((await s.accountsOf(s.owner.id)).map((a) => a.providerId)).toEqual(["credential"]);
        expect((await signIn(s.x, { email: "admin@example.com" })).error).toBeNull();
    });

    it("loses a stranger's passkey and agents when its real owner resets the password", async () => {
        const mails: { text: string }[] = [];
        const x = await open({
            edition: "self-hosted",
            sso: ssoFromEnv(env()),
            mailer: Layer.succeed(Mailer, {
                send: (mail) => Effect.sync(() => void mails.push(mail)),
            }),
        });
        const db = x.db as any;
        await bootstrapAdmin(x.auth, db, {
            ADMIN_EMAIL: "carol@example.com",
            ADMIN_PASSWORD: PASSWORD,
        });
        const [carol] = await db.select().from(user);
        const key = (id: string) => ({
            id,
            userId: carol.id,
            publicKey: "k",
            credentialID: id,
            counter: 0,
            deviceType: "singleDevice",
            backedUp: false,
        });
        const at = { createdAt: new Date(), updatedAt: new Date() };
        await db
            .insert(oauthClient)
            .values({ id: "agent", clientId: "agent", redirectUris: [], ...at });
        const consent = { clientId: "agent", userId: carol.id, scopes: ["monitors:read"], ...at };
        const reset = async (n: number) => {
            await db.insert(oauthConsent).values({ id: `c${n}`, ...consent });
            await x.send(
                "/api/auth/request-password-reset",
                "POST",
                { email: "carol@example.com" },
                ip(),
            );
            const token = /reset-password\/([^?\s]+)/.exec(mails.at(-1)!.text)![1]!;
            const body = { token, newPassword: `${PASSWORD} ${n}` };
            await expectStatus(await x.send("/api/auth/reset-password", "POST", body, ip()), 200);
            expect(await x.rows(oauthConsent)).toHaveLength(0);
        };
        await db.insert(passkey).values(key("strangers"));
        await reset(1);
        expect(await x.rows(passkey)).toHaveLength(0);
        // The address is hers now: the provider links by itself, and a later reset keeps her own passkey.
        expect((await signIn(x, { email: "carol@example.com" })).user?.id).toBe(carol.id);
        await db.insert(passkey).values(key("hers"));
        await reset(2);
        expect(await x.rows(passkey)).toHaveLength(1);
    });

    it("is taken from nobody on an address the provider has not verified", async () => {
        const s = await server({ PASSWORD_SIGN_IN: "off" });
        const admin = await signIn(s.x, { email: "admin@example.com", email_verified: false });
        expect(admin.error).toBe("account_not_linked");
        expect((await s.accountsOf(s.owner.id)).map((a) => a.providerId)).toEqual(["credential"]);
    });
});

describeDatabase("an owner whose provider is gone", () => {
    it("gets back in with a password reset, without ever having had a password", async () => {
        const mails: { to: string; text: string }[] = [];
        const x = await open({
            edition: "self-hosted",
            sso: ssoFromEnv(env()),
            mailer: Layer.succeed(Mailer, {
                send: (mail) => Effect.sync(() => void mails.push(mail)),
            }),
        });
        const lines: string[] = [];
        await issueSetupLink(x.db, ORIGIN, (line) => lines.push(line));
        const token = lines[0]!.split("#")[1]!;
        await signIn(x, { email: "ada@example.com" }, {}, { [SETUP]: token });

        await x.send(
            "/api/auth/request-password-reset",
            "POST",
            { email: "ada@example.com", redirectTo: "/reset-password" },
            ip(),
        );
        const reset = /reset-password\/([^?\s]+)/.exec(mails[0]!.text)![1]!;
        await expectStatus(
            await x.send(
                "/api/auth/reset-password",
                "POST",
                { token: reset, newPassword: PASSWORD },
                ip(),
            ),
            200,
        );
        const ada = await x.signIn("ada@example.com", PASSWORD);
        expect((await ada.call("/api/uptime/workspace")).role).toBe("owner");
    });
});

describeDatabase("the migration to one row for each identity", () => {
    const folder = readdirSync(join(import.meta.dir, "../drizzle")).find((name) =>
        name.endsWith("_one_account_per_identity"),
    )!;
    const file = join(import.meta.dir, "../drizzle", folder, "migration.sql");

    it("keeps the oldest of the copies and every other row, also when it runs twice", async () => {
        const s = await server();
        await s.db.execute(sql`drop index if exists account_provider_account_idx`);
        const row = (id: string, accountId: string, at: number) => ({
            id,
            userId: s.owner.id,
            providerId: "oidc",
            accountId,
            createdAt: new Date(at),
            updatedAt: new Date(at),
        });
        await s.db
            .insert(account)
            .values([row("b", "ada", 2), row("a", "ada", 1), row("c", "ada", 2), row("d", "x", 3)]);
        for (let i = 0; i < 2; i++) {
            for (const statement of readFileSync(file, "utf8").split("--> statement-breakpoint"))
                await s.db.execute(statement);
            const ids = (await s.accountsOf(s.owner.id))
                .filter((a) => a.providerId === "oidc")
                .map((a) => a.id);
            expect(ids.sort()).toEqual(["a", "d"]);
        }
        await expect(s.db.insert(account).values(row("e", "ada", 9))).rejects.toThrow();
    });
});

describeDatabase("a provider identity", () => {
    it("is not added next to another one of the same provider", async () => {
        const s = await server({ SSO_ALLOWED_DOMAINS: "example.org" });
        const first = await signIn(s.x, { email: "sam@example.org", sub: "old-sam" });
        const reused = await signIn(s.x, { email: "sam@example.org", sub: "new-sam" });
        expect(reused.error).toBe("another_identity");
        expect(reused.user).toBeNull();
        expect(await s.accountsOf(first.user!.id)).toHaveLength(1);
        expect((await signIn(s.x, { email: "sam@example.org", sub: "old-sam" })).error).toBeNull();
    });

    it("leaves none of the provider's tokens in the database", async () => {
        const s = await server({ SSO_ALLOWED_DOMAINS: "example.org" });
        for (let i = 0; i < 2; i++) await signIn(s.x, { email: "dee@example.org" });
        expect(
            await s.db.select().from(account).where(eq(account.providerId, "oidc")),
        ).toMatchObject([{ accessToken: null, refreshToken: null, idToken: null }]);
    });
});
