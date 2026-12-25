import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { apiKey } from "@better-auth/api-key";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { mcp } from "@better-auth/mcp";
import { passkey } from "@better-auth/passkey";
import { eq } from "drizzle-orm";
import { APIError, addOAuthServerContext, createAuthMiddleware } from "better-auth/api";
import { betterAuth } from "better-auth/minimal";
import { jwt, organization } from "better-auth/plugins";
import { createAccessControl } from "better-auth/plugins/access";
import {
    adminAc,
    defaultStatements,
    memberAc,
    ownerAc,
} from "better-auth/plugins/organization/access";
import * as schema from "./auth-schema";
import { linkDigest, linkOpens, teamSlug } from "./bootstrap";
import {
    join,
    afterReset,
    NO_SSO,
    pendingInvitation,
    SETUP_HEADER,
    ssoAuth,
    staysHere,
    type Sso,
} from "./sso";

export const mcpResource = (baseURL: string) => new URL("/mcp", baseURL).href;

export const MCP_SCOPE = "monitors:read";
export const MCP_WRITE_SCOPE = "monitors:write";

const statements = {
    ...defaultStatements,
    apiKey: ["create", "read", "update", "delete"],
} as const;
const ac = createAccessControl(statements);
const roles = {
    owner: ac.newRole({ ...ownerAc.statements, apiKey: ["create", "read", "update", "delete"] }),
    admin: ac.newRole({ ...adminAc.statements, apiKey: ["create", "read", "update", "delete"] }),
    member: ac.newRole({ ...memberAc.statements, apiKey: [] }),
};

export interface AuthOptions {
    db: unknown;
    secret: string;
    baseURL: string;
    selfHosted?: boolean;
    sso?: Sso;
    sendMail: (mail: { to: string; subject: string; text: string }) => Promise<void>;
}

function buildAuth(options: AuthOptions) {
    const { db, secret, baseURL, sendMail, selfHosted = false, sso = NO_SSO } = options;
    const providers = ssoAuth({
        auth: (): Auth => auth,
        db,
        sso,
        baseURL,
        selfHosted,
    });
    const auth = betterAuth({
        baseURL,
        secret,
        // Another better-auth app on a parent domain would otherwise send a cookie with our name, and the first one wins.
        advanced: {
            cookiePrefix: "uptime-kit",
            // Better Auth turns these off under NODE_ENV=test: on everywhere, so the tests see what a server does.
            disableOriginCheck: false,
            disableCSRFCheck: false,
        },
        database: providers.guarded(drizzleAdapter(db as never, { provider: "pg", schema })),
        socialProviders: providers.socialProviders,
        account: providers.account,
        user: { validateUserInfo: providers.validateUserInfo },
        ...(providers.errorURL ? { onAPIError: { errorURL: providers.errorURL } } : {}),
        emailAndPassword: {
            enabled: true,
            minPasswordLength: 8,
            requireEmailVerification: false,
            resetPasswordTokenExpiresIn: 60 * 60,
            revokeSessionsOnPasswordReset: true,
            onPasswordReset: ({ user }) => afterReset(db, user.id),
            sendResetPassword: async ({ user, url }) => {
                await sendMail({
                    to: user.email,
                    subject: "Reset your Wakebird password",
                    text: `Someone asked to reset the password of this account. To choose a new one, open this link within an hour:\n\n${url}\n\nIf it was not you, ignore this email: the password stays as it is.`,
                });
            },
        },
        plugins: [
            // Cast: an array of unknown length would cost the other plugins their types.
            ...(providers.plugins as []),
            passkey({ rpName: "Wakebird" }),
            organization({
                ac,
                roles,
                allowUserToCreateOrganization: false,
                sendInvitationEmail: async ({ id, email, organization, inviter }) => {
                    await sendMail({
                        to: email,
                        subject: `${inviter.user.name} invited you to ${organization.name} on Wakebird`,
                        text: `${inviter.user.name} invited you to join ${organization.name}. Open this link, then sign in${sso.passwordSignIn ? " or create an account" : ""} with this email address:\n\n${baseURL}/invite/${id}\n\nIf you do not know them, ignore this email.`,
                    });
                },
            }),
            apiKey({
                references: "organization",
                defaultPrefix: "uk_",
                requireName: true,
                maximumNameLength: 60,
                startingCharactersConfig: { charactersLength: 8 },
                keyExpiration: { minExpiresIn: 1, maxExpiresIn: 365 },
                // The window is in milliseconds.
                rateLimit: { enabled: true, timeWindow: 60_000, maxRequests: 120 },
                permissions: { defaultPermissions: { monitors: ["read"] } },
            }),
            jwt(),
            mcp({
                loginPage: "/signin",
                consentPage: "/oauth/consent",
                resource: mcpResource(baseURL),
                scopes: [MCP_SCOPE, MCP_WRITE_SCOPE, "offline_access"],
                clientRegistrationDefaultScopes: [MCP_SCOPE],
                clientRegistrationAllowedScopes: [MCP_SCOPE, MCP_WRITE_SCOPE, "offline_access"],
                // Agents on a laptop register a loopback redirect (http://localhost:port); "infer" reads that as a native app.
                clientRegistrationDefaultApplicationType: "infer",
                allowDynamicClientRegistration: true,
                allowUnauthenticatedClientRegistration: true,
                rateLimit: { register: { window: 3600, max: 10 } },
            }),
        ],
        session: { expiresIn: 60 * 60 * 24 * 7 },
        hooks: {
            before: createAuthMiddleware(async (ctx) => {
                const body = (ctx.body ?? {}) as Record<string, unknown>;
                const forbid = (message: string) => new APIError("FORBIDDEN", { message });
                const query = (ctx.query ?? {}) as Record<string, unknown>;
                for (const target of [
                    body.callbackURL,
                    body.errorCallbackURL,
                    body.newUserCallbackURL,
                    body.redirectTo,
                    query.callbackURL,
                ])
                    if (target && !staysHere(target, baseURL)) throw forbid("Invalid redirect");
                if (providers.passwordRefused(ctx.path))
                    throw forbid("Password sign-in is off on this server");
                // A token posted straight here has passed no state, PKCE or nonce check.
                if (body.idToken && (ctx.path === "/sign-in/social" || ctx.path === "/link-social"))
                    throw forbid("Sign in on the provider's own page");
                const setup = ctx.path === "/sign-in/social" && ctx.headers?.get(SETUP_HEADER);
                if (setup) {
                    if (!selfHosted || !(await linkOpens(db, setup)))
                        throw forbid(
                            "This setup link does not work. Use the newest one in your server's logs.",
                        );
                    await addOAuthServerContext({ setup: linkDigest(setup) });
                }
                if (!selfHosted || ctx.path !== "/sign-up/email") return;
                const email = String(body.email ?? "").trim();
                if (!(await pendingInvitation(db, email)))
                    throw forbid("Sign-up is by invitation on this server");
            }),
        },
        databaseHooks: {
            account: providers.accountHooks,
            user: {
                create: {
                    after: async (user, context) => {
                        if (selfHosted) {
                            // A provider has verified the address: its invitation or domain is taken up at once.
                            // Someone who signs up with a password accepts the invitation themselves.
                            if (context?.path === "/callback/:id")
                                await join(db, sso, user.id, user.email).catch(async (error) => {
                                    // Without this the next sign-in finds an account that is on no team.
                                    await (db as any)
                                        .delete(schema.user)
                                        .where(eq(schema.user.id, user.id));
                                    throw error;
                                });
                            return;
                        }
                        await createTeam(
                            auth,
                            `${user.name || user.email.split("@")[0]}'s team`,
                            user.id,
                        );
                    },
                },
            },
            session: {
                create: {
                    before: async (session, context) => {
                        if ((session as { activeOrganizationId?: string }).activeOrganizationId)
                            return;
                        const [first] =
                            (await context?.context.adapter.findMany<{ organizationId: string }>({
                                model: "member",
                                where: [{ field: "userId", value: session.userId }],
                                sortBy: { field: "createdAt", direction: "asc" },
                                limit: 1,
                            })) ?? [];
                        return (
                            first && {
                                data: { ...session, activeOrganizationId: first.organizationId },
                            }
                        );
                    },
                },
            },
        },
        trustedOrigins: [baseURL],
        rateLimit: {
            enabled: true,
            window: 60,
            max: 100,
            customRules: {
                "/sign-up/email": { window: 3600, max: 10 },
                "/sign-in/email": { window: 300, max: 10 },
                "/sign-in/social": { window: 60, max: 20 },
                "/link-social": { window: 60, max: 20 },
                "/request-password-reset": { window: 3600, max: 5 },
                "/reset-password": { window: 300, max: 10 },
            },
        },
    });
    return auth;
}

/**
 * `buildAuth`, built on first use. The OAuth provider reads and writes the database as it starts, which opens
 * a connection; building lazily keeps merely importing the app (`brick gen client`, `tsc`) from holding the process open.
 */
export function createAuth(options: AuthOptions): Auth {
    let built: Auth | undefined;
    return new Proxy({} as Auth, {
        get: (_, key) => Reflect.get((built ??= buildAuth(options)), key),
    });
}

export async function createTeam(auth: { api: any }, name: string, userId: string) {
    return auth.api.createOrganization({ body: { name, slug: teamSlug(name), userId } });
}

export type Auth = ReturnType<typeof buildAuth>;

export function authSecret(file = ".data/auth-secret"): string {
    const fromEnv = process.env.AUTH_SECRET;
    if (fromEnv) return fromEnv;
    if (process.env.NODE_ENV === "production")
        throw new Error("Set AUTH_SECRET (32 or more random characters) in production");
    try {
        const stored = readFileSync(file, "utf8").trim();
        if (stored.length >= 32) return stored;
    } catch {}
    const made = randomBytes(32).toString("hex");
    try {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, made, { mode: 0o600 });
    } catch {}
    return made;
}
