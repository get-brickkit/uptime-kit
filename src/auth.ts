import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { apiKey } from "@better-auth/api-key";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { mcp } from "@better-auth/mcp";
import { passkey } from "@better-auth/passkey";
import { and, eq, gt, sql } from "drizzle-orm";
import { APIError, createAuthMiddleware } from "better-auth/api";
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
import { invitation } from "./auth-schema";

/** The MCP endpoint: the protected resource its access tokens are bound to. */
export const mcpResource = (baseURL: string) => new URL("/mcp", baseURL).href;

/** The scope every MCP client needs: reading. */
export const MCP_SCOPE = "monitors:read";
/** The scope that also lets an MCP client create, change and delete monitors, channels and status pages. */
export const MCP_WRITE_SCOPE = "monitors:write";

/** API keys are an organization's, managed by owners and admins; a member has no say over them. */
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
    /** The service's Drizzle database, which holds the auth tables. */
    db: unknown;
    /** Signs sessions. At least 32 characters. */
    secret: string;
    /** Where the page is served: the origin that may call the auth routes, and the base of their URLs. */
    baseURL: string;
    /** Sends an email: the password reset link and team invitations. */
    /** Self-hosted: no personal organizations, and sign-up needs an invitation. */
    selfHosted?: boolean;
    sendMail: (mail: { to: string; subject: string; text: string }) => Promise<void>;
}

/**
 * Email and password accounts with Better Auth, as `examples/pages` does it,
 * on SQLite instead of Postgres: the Drizzle adapter with `provider: "pg"`.
 * Passkeys sign in an account that has added one. A forgotten password is reset by
 * a link sent by email. Sign-up, sign-in and reset requests are rate limited per address.
 */
function buildAuth({ db, secret, baseURL, sendMail, selfHosted = false }: AuthOptions) {
    // Raised only around the first-user bootstrap, which runs before the server listens.
    let signUpOpen = false;
    const auth = betterAuth({
        baseURL,
        secret,
        database: drizzleAdapter(db as never, { provider: "pg", schema }),
        emailAndPassword: {
            enabled: true,
            minPasswordLength: 8,
            requireEmailVerification: false,
            resetPasswordTokenExpiresIn: 60 * 60,
            revokeSessionsOnPasswordReset: true,
            sendResetPassword: async ({ user, url }) => {
                await sendMail({
                    to: user.email,
                    subject: "Reset your Uptime Kit password",
                    text: `Someone asked to reset the password of this account. To choose a new one, open this link within an hour:\n\n${url}\n\nIf it was not you, ignore this email: the password stays as it is.`,
                });
            },
        },
        plugins: [
            passkey({ rpName: "Uptime Kit" }),
            organization({
                ac,
                roles,
                // Every account gets its team at sign-up; more are not needed.
                allowUserToCreateOrganization: false,
                // Built-in roles only (owner, admin, member). Custom roles would plug in here with `dynamicAccessControl`, a licensed feature.
                sendInvitationEmail: async ({ id, email, organization, inviter }) => {
                    await sendMail({
                        to: email,
                        subject: `${inviter.user.name} invited you to ${organization.name} on Uptime Kit`,
                        text: `${inviter.user.name} invited you to join ${organization.name}. Sign in, or create an account with this email address, and open this link:\n\n${baseURL}/invite/${id}\n\nIf you do not know them, ignore this email.`,
                    });
                },
            }),
            apiKey({
                references: "organization",
                defaultPrefix: "uk_",
                requireName: true,
                maximumNameLength: 60,
                // Shown in the list to tell keys apart: the prefix and a few characters.
                startingCharactersConfig: { charactersLength: 8 },
                keyExpiration: { minExpiresIn: 1, maxExpiresIn: 365 },
                // Per key; a leaked key cannot hammer the server. The window is in milliseconds.
                rateLimit: { enabled: true, timeWindow: 60_000, maxRequests: 120 },
                // A key made any other way can only read; `createApiKey` (create-app.ts) is what grants write. The routes verify these permissions.
                permissions: { defaultPermissions: { monitors: ["read"] } },
            }),
            // Signs the OAuth access tokens that MCP clients use.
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
                // MCP clients register themselves; every client still needs the person's consent.
                allowDynamicClientRegistration: true,
                allowUnauthenticatedClientRegistration: true,
                rateLimit: { register: { window: 3600, max: 10 } },
            }),
        ],
        session: { expiresIn: 60 * 60 * 24 * 7 },
        hooks: {
            before: createAuthMiddleware(async (ctx) => {
                if (!selfHosted || signUpOpen || ctx.path !== "/sign-up/email") return;
                const email = String((ctx.body as { email?: unknown } | undefined)?.email ?? "")
                    .trim()
                    .toLowerCase();
                const [invited] = await (db as any)
                    .select({ id: invitation.id })
                    .from(invitation)
                    .where(
                        and(
                            eq(sql`lower(${invitation.email})`, email),
                            eq(invitation.status, "pending"),
                            gt(invitation.expiresAt, new Date()),
                        ),
                    )
                    .limit(1);
                if (!invited)
                    throw new APIError("FORBIDDEN", {
                        message: "Sign-up is by invitation on this server",
                    });
            }),
        },
        databaseHooks: {
            user: {
                create: {
                    // Every account has a team: its own, with the person as owner. Self-hosted accounts join the inviter's team instead.
                    after: async (user) => {
                        if (selfHosted) return;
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
                    // Work starts in the person's first team unless they chose another.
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
                "/request-password-reset": { window: 3600, max: 5 },
                "/reset-password": { window: 300, max: 10 },
            },
        },
    });
    return Object.assign(auth, {
        /** Runs `fn` with the invitation rule lifted: the first user of a self-hosted server. */
        bootstrapping: async <T>(fn: () => Promise<T>) => {
            signUpOpen = true;
            try {
                return await fn();
            } finally {
                signUpOpen = false;
            }
        },
    });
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

/** Makes an organization with `userId` as its owner. The slug is the name plus a random suffix, so names may repeat. */
export async function createTeam(auth: { api: any }, name: string, userId: string) {
    const base = name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
    return auth.api.createOrganization({
        body: { name, slug: `${base || "team"}-${randomBytes(4).toString("hex")}`, userId },
    });
}

export type Auth = ReturnType<typeof buildAuth>;

/**
 * The signing secret: `AUTH_SECRET`, or in development one made once and kept
 * next to the database, so sessions survive a restart and nothing guessable
 * ships in the source. Production must set `AUTH_SECRET`.
 */
export function authSecret(file = ".data/auth-secret"): string {
    const fromEnv = process.env.AUTH_SECRET;
    if (fromEnv) return fromEnv;
    if (process.env.NODE_ENV === "production")
        throw new Error("Set AUTH_SECRET (32 or more random characters) in production");
    try {
        const stored = readFileSync(file, "utf8").trim();
        if (stored.length >= 32) return stored;
    } catch {
        // Not made yet.
    }
    const made = randomBytes(32).toString("hex");
    try {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, made, { mode: 0o600 });
    } catch {
        // Unwritable: sessions last until this process restarts.
    }
    return made;
}
