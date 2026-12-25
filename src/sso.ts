/**
 * Sign-in with OpenID Connect, Google and GitHub: the settings, and who it lets in.
 *
 * - No account is made on an address the provider has not verified.
 * - On a self-hosted server a new account needs a pending invitation or an allowed domain.
 * - A provider joins an existing account by itself only when both addresses are verified. Whoever made an account
 *   with an address they never proved could be someone else, and would keep its password.
 *   With password sign-in off (self-hosted) there is no other way in, so the account goes to the person the provider
 *   vouches for, and everything that opened it before is deleted first.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { genericOAuth } from "better-auth/plugins";
import { APIError, getOAuthState } from "better-auth/api";
import { github, google } from "better-auth/social-providers";
import type { GenericEndpointContext } from "@better-auth/core";
import type { DBAdapterInstance } from "better-auth/types";
import { and, asc, desc, eq, gt, sql } from "drizzle-orm";
import type { Auth } from "./auth";
import {
    account,
    invitation,
    member,
    oauthAccessToken,
    oauthConsent,
    oauthRefreshToken,
    organization,
    passkey,
    session,
    user,
    verification,
} from "./auth-schema";
import { createOwner, hasUser, isEmail } from "./bootstrap";
import { endInvitations } from "./invitations";

interface Client {
    clientId: string;
    clientSecret: string;
}

export interface Sso {
    oidc?: Client & { issuer: string; name: string; scopes: string[]; trustEmail: boolean };
    google?: Client;
    github?: Client;
    passwordSignIn: boolean;
    allowedDomains: string[];
    defaultRole: "member" | "admin";
}

export const NO_SSO: Sso = { passwordSignIn: true, allowedDomains: [], defaultRole: "member" };

export function ssoFromEnv(env: Record<string, string | undefined>): Sso {
    const get = (key: string) => env[key]?.trim() || undefined;
    /** All of `keys`, or none of them and none of `extras`. */
    const all = (name: string, keys: string[], extras: string[] = []) => {
        if (![...keys, ...extras].some(get)) return undefined;
        const missing = keys.filter((key) => !get(key));
        if (missing.length > 0)
            throw new Error(`${name} is only half set up: set ${missing.join(" and ")} too`);
        return keys.map((key) => get(key)!);
    };
    const client = (name: string, prefix: string): Client | undefined => {
        const found = all(name, [`${prefix}_CLIENT_ID`, `${prefix}_CLIENT_SECRET`]);
        return found && { clientId: found[0]!, clientSecret: found[1]! };
    };

    const sso: Sso = {
        ...NO_SSO,
        google: client("Google sign-in", "GOOGLE"),
        github: client("GitHub sign-in", "GITHUB"),
    };
    const oidc = all(
        "OpenID Connect sign-in",
        ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"],
        ["OIDC_NAME", "OIDC_SCOPES", "OIDC_TRUST_EMAIL"],
    );
    if (oidc) {
        const issuer = oidc[0]!.replace(/\/\.well-known\/openid-configuration$/, "");
        if (!/^https?:\/\/./.test(issuer) || !URL.canParse(issuer))
            throw new Error("OIDC_ISSUER is the address of your provider, starting with https://");
        const scopes = (get("OIDC_SCOPES") ?? "openid email profile")
            .split(/[\s,]+/)
            .filter(Boolean);
        sso.oidc = {
            issuer: issuer.replace(/\/+$/, ""),
            clientId: oidc[1]!,
            clientSecret: oidc[2]!,
            name: get("OIDC_NAME") ?? "SSO",
            scopes: scopes.includes("openid") ? scopes : ["openid", ...scopes],
            trustEmail: get("OIDC_TRUST_EMAIL") === "1",
        };
    }

    const role = get("SSO_DEFAULT_ROLE") ?? "member";
    if (role !== "member" && role !== "admin")
        throw new Error(`SSO_DEFAULT_ROLE must be member or admin, not "${role}"`);
    sso.defaultRole = role;
    sso.allowedDomains = (get("SSO_ALLOWED_DOMAINS") ?? "")
        .toLowerCase()
        .split(/[\s,]+/)
        .filter(Boolean)
        .map((domain) => domain.replace(/^@/, ""));
    for (const domain of sso.allowedDomains)
        if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain))
            throw new Error(
                `SSO_ALLOWED_DOMAINS takes plain domains, such as example.com, not "${domain}". List each sub-domain by itself.`,
            );

    const passwords = get("PASSWORD_SIGN_IN") ?? "on";
    if (passwords !== "on" && passwords !== "off")
        throw new Error(`PASSWORD_SIGN_IN must be on or off, not "${passwords}"`);
    sso.passwordSignIn = passwords === "on";
    if (!sso.passwordSignIn && providersOf(sso).length === 0)
        throw new Error(
            "PASSWORD_SIGN_IN=off needs a sign-in provider, or nobody could sign in. Set OIDC_ISSUER, GOOGLE_CLIENT_ID or GITHUB_CLIENT_ID, or remove it.",
        );
    return sso;
}

/** `issuer`: a link to OpenID Connect counts only for the provider it was made with. */
export const providersOf = (
    sso: Sso,
): { id: "oidc" | "google" | "github"; name: string; issuer?: string }[] => [
    ...(sso.oidc ? [{ id: "oidc" as const, name: sso.oidc.name, issuer: sso.oidc.issuer }] : []),
    ...(sso.google ? [{ id: "google" as const, name: "Google" }] : []),
    ...(sso.github ? [{ id: "github" as const, name: "GitHub" }] : []),
];

export async function pendingInvitation(db: any, email: string) {
    const invited = eq(sql`lower(${invitation.email})`, email.toLowerCase());
    await endInvitations(db, invited);
    const [row] = await db
        .select()
        .from(invitation)
        .where(and(invited, eq(invitation.status, "pending"), gt(invitation.expiresAt, new Date())))
        .orderBy(desc(invitation.createdAt))
        .limit(1);
    return row as typeof invitation.$inferSelect | undefined;
}

/** Where a new person with this verified address belongs on a self-hosted server, or nowhere. */
export async function admission(db: any, sso: Sso, email: string) {
    const invited = await pendingInvitation(db, email);
    if (invited)
        return {
            organizationId: invited.organizationId,
            role: invited.role ?? "member",
            invitationId: invited.id,
        };
    const domain = email.slice(email.lastIndexOf("@") + 1).toLowerCase();
    if (!sso.allowedDomains.includes(domain)) return null;
    const [first] = await db
        .select({ id: organization.id })
        .from(organization)
        .orderBy(asc(organization.createdAt))
        .limit(1);
    return first
        ? { organizationId: first.id as string, role: sso.defaultRole, invitationId: null }
        : null;
}

/** Puts a new person on the team that invited them, or the first team for an allowed domain. */
export async function join(db: any, sso: Sso, userId: string, email: string): Promise<void> {
    const place = await admission(db, sso, email);
    if (!place) throw new Error("The invitation or the allowed domain is gone");
    await db.transaction(async (tx: any) => {
        await tx.insert(member).values({
            id: crypto.randomUUID(),
            organizationId: place.organizationId,
            userId,
            role: place.role,
            createdAt: new Date(),
        });
        if (!place.invitationId) return;
        // Since it was read an admin may have cancelled it, or its sender may have lost the right to send it.
        await endInvitations(tx, eq(invitation.id, place.invitationId));
        const taken = await tx
            .update(invitation)
            .set({ status: "accepted" })
            .where(and(eq(invitation.id, place.invitationId), eq(invitation.status, "pending")))
            .returning({ id: invitation.id });
        if (taken.length === 0) throw new Error("The invitation is gone");
    });
}

const PASSWORD_PATHS = new Set([
    "/sign-up/email",
    "/sign-in/email",
    "/request-password-reset",
    "/reset-password",
    "/reset-password/:token",
    "/change-password",
    "/verify-password",
]);

export const SETUP_HEADER = "x-wakebird-setup";

/** A name from outside, as it can be stored: Postgres takes no null character in text. */
const short = (value: unknown) =>
    String(value ?? "")
        .replaceAll("\0", "")
        .trim()
        .slice(0, 100);

const refuse = (
    error:
        | "account_not_linked"
        | "another_identity"
        | "invite_required"
        | "provider_silent"
        | "setup_link",
) => ({ error });

/** Told to the browser once, by a cookie, because the way back from a provider can end on any page. */
export const CLAIMED_COOKIE = "wakebird_claimed";

const AGENTS = [oauthAccessToken, oauthRefreshToken, oauthConsent];

/** Runs `change` with the account held, and says whether its address was proven before. */
const holding = (db: any, userId: string, change: (tx: any, proven: boolean) => Promise<void>) =>
    db.transaction(async (tx: any) => {
        const [row] = await tx
            .select({ proven: user.emailVerified })
            .from(user)
            .where(eq(user.id, userId))
            .for("update");
        if (row) await change(tx, row.proven);
    });

/**
 * Gives an account to the person a provider vouches for: nothing that opened it before does so afterwards.
 * False when the address was proven meanwhile, by another sign-in of theirs.
 */
export async function claim(db: any, userId: string): Promise<boolean> {
    let claimed = false;
    await holding(db, userId, async (tx, proven) => {
        if (proven) return;
        for (const table of [...AGENTS, passkey, session])
            await tx.delete(table).where(eq(table.userId, userId));
        await tx
            .delete(account)
            .where(and(eq(account.userId, userId), eq(account.providerId, "credential")));
        // A password reset that was asked for and not used yet.
        await tx.delete(verification).where(eq(verification.value, userId));
        await tx.update(user).set({ emailVerified: true }).where(eq(user.id, userId));
        claimed = true;
    });
    return claimed;
}

/**
 * After a reset by email. Whoever knew the old password may have connected agents. And the first time someone
 * proves the address, a passkey from before could be a stranger's. Better Auth ends the sessions itself.
 */
export const afterReset = (db: any, userId: string): Promise<void> =>
    holding(db, userId, async (tx, proven) => {
        for (const table of proven ? AGENTS : [...AGENTS, passkey])
            await tx.delete(table).where(eq(table.userId, userId));
        if (!proven) await tx.update(user).set({ emailVerified: true }).where(eq(user.id, userId));
    });

const PROVIDER_LIMIT_MS = 8_000;
/** The request being answered, and whether its browser was already told that the provider is silent. */
const waiting = new AsyncLocalStorage<{ late: boolean }>();
const SILENT = "Your sign-in provider does not answer. Try again, or sign in another way.";

/** Better Auth asks a provider without a time limit in places. No request here waits longer than this for one. */
export async function withProviderLimit(
    request: Request,
    handle: (request: Request) => Promise<Response>,
): Promise<Response> {
    const { pathname } = new URL(request.url);
    const back = pathname.startsWith("/api/auth/callback/");
    if (!back && !/^\/api\/auth\/(sign-in\/social|link-social)$/.test(pathname))
        return handle(request);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = { late: false };
    const late = new Promise<null>((done) => {
        timer = setTimeout(() => {
            wait.late = true;
            done(null);
        }, PROVIDER_LIMIT_MS);
    });
    const answer = await Promise.race([waiting.run(wait, () => handle(request)), late]);
    clearTimeout(timer);
    // 404: its address could not be read just now. The next request tries again.
    if (answer && (back || answer.status !== 404)) return answer;
    return back
        ? new Response(null, {
              status: 302,
              headers: { location: "/signin?error=provider_silent" },
          })
        : Response.json({ message: SILENT }, { status: 504 });
}

/** Says once, at the start, when the OpenID provider cannot be reached. Everything else starts without it. */
export async function checkProvider(
    sso: Sso,
    log: (line: string) => void = console.warn,
): Promise<void> {
    if (!sso.oidc) return;
    const url = discoveryOf(sso.oidc.issuer);
    const reason = await fetch(url, { signal: AbortSignal.timeout(5_000) }).then(
        (answer) => (answer.ok ? null : `it answered ${answer.status}`),
        (error: Error) => error.message,
    );
    if (reason)
        log(
            `[uptime] ${sso.oidc.name} sign-in does not work yet: could not read ${url} (${reason}). It is tried again at each sign-in.`,
        );
}
const discoveryOf = (issuer: string) => `${issuer}/.well-known/openid-configuration`;

/** What Better Auth needs for the providers that are set, and the rules above as its hooks. */
export function ssoAuth(options: {
    auth: () => Auth;
    db: any;
    sso: Sso;
    baseURL: string;
    selfHosted: boolean;
}) {
    const { auth, db, sso, selfHosted, baseURL } = options;
    const providers = providersOf(sso);

    /**
     * Runs for every identity a provider returns, before Better Auth looks for its account. With a setup link in
     * the flow, the first account is made here, whole and under the same lock as the password form; Better Auth
     * then finds it by its address and links the provider to it.
     */
    const identified = async (who: { email: string; name?: unknown; emailVerified?: unknown }) => {
        if (waiting.getStore()?.late) return;
        const state = await getOAuthState();
        const link = state?.serverContext?.setup;
        const email = who.email.toLowerCase();
        if (typeof link !== "string" || who.emailVerified !== true || !isEmail(email)) return;
        await createOwner(
            auth(),
            db,
            {
                email,
                name: short(who.name) || email.split("@")[0]!,
                team: short(state?.team) || "My team",
            },
            link,
        );
    };

    const checked = <P extends { getUserInfo: (token: any) => Promise<any> }>(provider: P) => ({
        getUserInfo: async (token: any) => {
            const found = await provider.getUserInfo(token);
            if (found?.user.email) await identified(found.user);
            return found;
        },
    });

    const oidc = sso.oidc;
    const verified = ({ email_verified: claim }: Record<string, unknown>) =>
        claim === undefined ? oidc?.trustEmail === true : claim === true || claim === "true";
    /** Who someone is at a provider, as `account.accountId` keeps it. */
    const identityOf = (providerId: string, profile: Record<string, unknown> = {}) =>
        providerId === "oidc"
            ? `${oidc?.issuer} ${profile.sub}`
            : String(profile.sub ?? profile.id);
    /** A sign-in method that works with the settings of today. */
    const works = (a: { providerId: string; accountId: string }) =>
        a.providerId === "credential"
            ? sso.passwordSignIn
            : providers.some(
                  (p) =>
                      p.id === a.providerId &&
                      (p.issuer === undefined || a.accountId.startsWith(`${p.issuer} `)),
              );

    const config = oidc && {
        providerId: "oidc",
        name: oidc.name,
        discoveryUrl: discoveryOf(oidc.issuer),
        clientId: oidc.clientId,
        clientSecret: oidc.clientSecret,
        scopes: oidc.scopes,
        pkce: true,
        requireIdTokenVerification: true,
        // The issuer is part of the identity: another provider's same `sub` is someone else.
        // Nothing without an ID token, which is where the signature and the nonce are.
        accountSubject: async ({
            tokens,
            profile,
        }: {
            tokens: { idToken?: string | undefined };
            profile: Record<string, unknown>;
        }) => {
            if (!tokens.idToken || !profile.sub) return "";
            if (typeof profile.email === "string")
                await identified({
                    email: profile.email,
                    name: profile.name,
                    emailVerified: verified(profile),
                });
            return identityOf("oidc", profile);
        },
        mapProfileToUser: (profile: Record<string, unknown>) => ({
            emailVerified: verified(profile),
            name: short(profile.name) || String(profile.email ?? "").split("@")[0]!,
        }),
    };
    const plugins = config
        ? [
              {
                  ...genericOAuth({ config: [config] }),
                  // Its own `init` reads the provider's address with no time limit, and all of sign-in waits for it.
                  // As a provider that is still to be read, it is read at the first sign-in, with a limit.
                  init: (ctx: { socialProviders: unknown[] }) => ({
                      context: {
                          socialProviders: ctx.socialProviders,
                          genericOAuthPendingDiscovery: new Map([["oidc", config]]),
                      },
                  }),
              },
          ]
        : [];

    const socialProviders = {
        ...(sso.google && {
            google: {
                ...sso.google,
                prompt: "select_account" as const,
                ...checked(google(sso.google)),
            },
        }),
        ...(sso.github && { github: { ...sso.github, ...checked(github(sso.github)) } }),
    };

    /** Better Auth's own rule for an unverified local address is off (see `account`): this is it. */
    const validateUserInfo = async (
        data: {
            user: { id?: unknown; email?: unknown; emailVerified?: unknown };
            source: {
                method: string;
                action: string;
                oauth?: { providerId: string; profile?: Record<string, unknown> };
            };
        },
        ctx: GenericEndpointContext,
    ) => {
        const { method, action, oauth } = data.source;
        if (method !== "oauth" || !oauth) return;
        // The provider answered after all, but the browser has gone: nothing may change behind the person's back.
        if (waiting.getStore()?.late) return refuse("provider_silent");
        const state = await getOAuthState();
        if (action === "create-user") {
            // The same answer as for an address that has an account here: an unverified one learns nothing.
            if (data.user.emailVerified !== true) return refuse("account_not_linked");
            if (!selfHosted) return;
            const email = String(data.user.email ?? "");
            if (!isEmail(email.toLowerCase())) return refuse("invite_required");
            if (await admission(db, sso, email)) return;
            return refuse(
                state?.serverContext?.setup && !(await hasUser(db))
                    ? "setup_link"
                    : "invite_required",
            );
        }
        if (action !== "link-account") return;
        const userId = String(data.user.id);
        // An address can pass to another person. Their identity at the provider is a new one: not this account's.
        const identity = identityOf(oauth.providerId, oauth.profile);
        const own = await db.select().from(account).where(eq(account.userId, userId));
        if (
            own.some(
                (a: { providerId: string; accountId: string }) =>
                    a.providerId === oauth.providerId && a.accountId !== identity && works(a),
            )
        )
            return refuse("another_identity");
        // A link started on the profile page: the signed-in person has shown the account is theirs.
        if (state?.link) return;
        const [local] = await db
            .select({ emailVerified: user.emailVerified })
            .from(user)
            .where(eq(user.id, userId));
        if (local?.emailVerified) return;
        // In the cloud edition the team belongs to whoever made the account, with keys of its own.
        if (!selfHosted || sso.passwordSignIn) return refuse("account_not_linked");
        if (await claim(db, userId))
            ctx.setCookie(CLAIMED_COOKIE, "1", { path: "/", maxAge: 600, sameSite: "lax" });
    };

    /** The provider's tokens are not kept: nothing here uses them after the sign-in. */
    const withoutTokens = async (row: Record<string, unknown>) => ({
        data: { ...row, accessToken: null, refreshToken: null, idToken: null },
    });

    /**
     * A provider is only ever linked when it has verified the account's own address, so the link proves it.
     * Better Auth notes that for a link made at sign-in, not for one made on the profile page.
     */
    const proven = async (row: { userId: string; providerId: string }) => {
        if (row.providerId === "credential") return;
        await db.update(user).set({ emailVerified: true }).where(eq(user.id, row.userId));
    };

    /** Better Auth's store, with what must also hold when two requests run at the same time. */
    const guarded =
        (store: DBAdapterInstance): DBAdapterInstance =>
        (options) => {
            const inner = store(options);
            const outer: typeof inner = {
                ...inner,
                // As the store does it: without a database transaction. It would hand out itself, not this.
                transaction: (run) => run(outer),
                create: async (args: any) => {
                    try {
                        return await inner.create(args);
                    } catch (error) {
                        const code = (error as { cause?: { code?: string } }).cause?.code;
                        if (args.model !== "account" || code !== "23505") throw error;
                        // The other of two sign-ins was first. It linked the same identity to the same person?
                        const { providerId, accountId, userId } = args.data;
                        const there = await inner.findOne<{ userId: string }>({
                            model: "account",
                            where: [
                                { field: "providerId", value: providerId },
                                { field: "accountId", value: accountId },
                            ],
                        });
                        if (there?.userId !== userId) throw error;
                        return there as never;
                    }
                },
                delete: async (args) => {
                    const id = args.where.find((w) => w.field === "id")?.value;
                    if (args.model !== "account" || typeof id !== "string")
                        return inner.delete(args);
                    await db.transaction(async (tx: any) => {
                        const [row] = await tx.select().from(account).where(eq(account.id, id));
                        if (!row) return;
                        await tx
                            .select({ id: user.id })
                            .from(user)
                            .where(eq(user.id, row.userId))
                            .for("update");
                        const own = await tx
                            .select()
                            .from(account)
                            .where(eq(account.userId, row.userId));
                        if (!own.some((a: typeof row) => a.id !== id && works(a)))
                            throw new APIError("FORBIDDEN", {
                                message:
                                    "This is your only way to sign in. Link another one before you remove it.",
                            });
                        await tx.delete(account).where(eq(account.id, id));
                    });
                },
            };
            return outer;
        };

    return {
        plugins,
        socialProviders,
        validateUserInfo,
        guarded,
        accountHooks: {
            create: { before: withoutTokens, after: proven },
            update: { before: withoutTokens },
        },
        account: {
            // Unlinking is checked where the row is deleted, in `guarded`.
            accountLinking: { requireLocalEmailVerified: false, allowUnlinkingAll: true },
        },
        // A flow that loses its state has nowhere else to say so.
        errorURL: providers.length > 0 ? `${baseURL.replace(/\/+$/, "")}/signin` : undefined,
        passwordRefused: (path: string) => !sso.passwordSignIn && PASSWORD_PATHS.has(path),
    };
}

/** Whether Better Auth may send a browser there. It lets `/..//other.site` pass, which a browser reads as `//other.site`. */
export function staysHere(target: unknown, baseURL: string): boolean {
    if (typeof target !== "string" || !URL.canParse(target, baseURL)) return false;
    const { origin, pathname } = new URL(target, baseURL);
    return origin === new URL(baseURL).origin && !pathname.startsWith("//");
}
