/**
 * Sign-in with OpenID Connect, Google and GitHub: the settings, and who it lets in.
 *
 * - No account is made on an address the provider has not verified.
 * - On a self-hosted server a new account needs a pending invitation or an allowed domain.
 * - A provider joins an existing account only on a verified address, and only when the account's own address is
 *   proven: it is verified, or (self-hosted) it is on a team. Otherwise anyone could make the account first, with
 *   someone else's address, and keep its password.
 */
import { genericOAuth } from "better-auth/plugins";
import { getOAuthState } from "better-auth/api";
import { github, google } from "better-auth/social-providers";
import { and, asc, desc, eq, gt, sql } from "drizzle-orm";
import type { Auth } from "./auth";
import { invitation, member, organization, user } from "./auth-schema";
import { createOwner, hasUser, isEmail } from "./bootstrap";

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

export const providersOf = (sso: Sso): { id: "oidc" | "google" | "github"; name: string }[] => [
    ...(sso.oidc ? [{ id: "oidc" as const, name: sso.oidc.name }] : []),
    ...(sso.google ? [{ id: "google" as const, name: "Google" }] : []),
    ...(sso.github ? [{ id: "github" as const, name: "GitHub" }] : []),
];

export async function pendingInvitation(db: any, email: string) {
    const [row] = await db
        .select()
        .from(invitation)
        .where(
            and(
                eq(sql`lower(${invitation.email})`, email.toLowerCase()),
                eq(invitation.status, "pending"),
                gt(invitation.expiresAt, new Date()),
            ),
        )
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
        // An admin may have cancelled it since it was read.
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

const refuse = (error: "account_not_linked" | "invite_required" | "setup_link") => ({ error });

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
    const plugins = oidc
        ? [
              genericOAuth({
                  config: [
                      {
                          providerId: "oidc",
                          name: oidc.name,
                          discoveryUrl: `${oidc.issuer}/.well-known/openid-configuration`,
                          clientId: oidc.clientId,
                          clientSecret: oidc.clientSecret,
                          scopes: oidc.scopes,
                          pkce: true,
                          requireIdTokenVerification: true,
                          // The issuer is part of the identity: another provider's same `sub` is someone else.
                          // Nothing without an ID token, which is where the signature and the nonce are.
                          accountSubject: async ({ tokens, profile }) => {
                              if (!tokens.idToken || !profile.sub) return "";
                              if (typeof profile.email === "string")
                                  await identified({
                                      email: profile.email,
                                      name: profile.name,
                                      emailVerified: verified(profile),
                                  });
                              return `${oidc.issuer} ${profile.sub}`;
                          },
                          mapProfileToUser: (profile) => ({
                              emailVerified: verified(profile),
                              name:
                                  short(profile.name) || String(profile.email ?? "").split("@")[0]!,
                          }),
                      },
                  ],
              }),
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
    const validateUserInfo = async (data: {
        user: { id?: unknown; email?: unknown; emailVerified?: unknown };
        source: { method: string; action: string };
    }) => {
        if (data.source.method !== "oauth") return;
        const state = await getOAuthState();
        if (data.source.action === "create-user") {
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
        // A link started on the profile page: the signed-in person has shown the account is theirs.
        if (data.source.action !== "link-account" || state?.link) return;
        const [local] = await db
            .select({ emailVerified: user.emailVerified })
            .from(user)
            .where(eq(user.id, String(data.user.id)));
        if (local?.emailVerified) return;
        if (selfHosted) {
            const [onTeam] = await db
                .select({ id: member.id })
                .from(member)
                .where(eq(member.userId, String(data.user.id)))
                .limit(1);
            if (onTeam) return;
        }
        return refuse("account_not_linked");
    };

    return {
        plugins,
        socialProviders,
        validateUserInfo,
        account: {
            encryptOAuthTokens: true,
            accountLinking: { requireLocalEmailVerified: false },
        },
        // A flow that loses its state has nowhere else to say so.
        errorURL: providers.length > 0 ? `${baseURL.replace(/\/+$/, "")}/signin` : undefined,
        passwordRefused: (path: string) => !sso.passwordSignIn && PASSWORD_PATHS.has(path),
        /** Whether the person keeps a way in once this account row is gone. */
        keepsAWayIn: (accounts: { id: string; providerId: string }[], unlinked: string) =>
            !accounts.some((a) => a.id === unlinked) ||
            accounts.some(
                (a) =>
                    a.id !== unlinked &&
                    (a.providerId === "credential"
                        ? sso.passwordSignIn
                        : providers.some((p) => p.id === a.providerId)),
            ),
    };
}
