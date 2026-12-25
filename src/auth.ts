import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { apiKey } from "@better-auth/api-key";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { mcp } from "@better-auth/mcp";
import type { GenericEndpointContext } from "@better-auth/core";
import { passkey } from "@better-auth/passkey";
import { and, eq, gt, sql } from "drizzle-orm";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { symmetricDecrypt } from "better-auth/crypto";
import { betterAuth } from "better-auth/minimal";
import { jwt, organization, type Jwk, type JwtOptions } from "better-auth/plugins";
import { createAccessControl } from "better-auth/plugins/access";
import {
    adminAc,
    defaultStatements,
    memberAc,
    ownerAc,
} from "better-auth/plugins/organization/access";
import * as schema from "./auth-schema";
import { invitation } from "./auth-schema";
import { endInvitations } from "./invitations";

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

// Better Auth has no hook of its own for a person who leaves.
const MEMBER_CHANGES = new Set([
    "/organization/remove-member",
    "/organization/leave",
    "/organization/update-member-role",
]);

const invitedAs = (email: unknown) =>
    eq(sql`lower(${invitation.email})`, String(email).trim().toLowerCase());

export interface AuthOptions {
    db: unknown;
    secret: string;
    baseURL: string;
    selfHosted?: boolean;
    sendMail: (mail: { to: string; subject: string; text: string }) => Promise<void>;
}

// Read on every session, so not without a limit.
const NEWEST_KEYS = 1000;
const KEY_MS = 3_000;

/**
 * The signing keys that this secret opens. Better Auth fails on any other, and then nobody can sign in after the secret
 * changed. With none left it makes a new one. The old ones stay in the table for the day their secret is put back.
 */
function signingKeys(db: unknown): NonNullable<JwtOptions["adapter"]> {
    let told = false;
    let making: Promise<Jwk> | undefined;
    const getJwks = async ({ context }: GenericEndpointContext) => {
        const keys = await context.adapter.findMany<Jwk>({
            model: "jwks",
            sortBy: { field: "createdAt", direction: "desc" },
            limit: NEWEST_KEYS,
        });
        const opens = await Promise.all(
            keys.map(async ({ privateKey }) => {
                try {
                    await symmetricDecrypt({
                        key: context.secretConfig,
                        data: JSON.parse(privateKey),
                    });
                    return true;
                } catch {
                    return false;
                }
            }),
        );
        const usable = keys.filter((_, i) => opens[i]);
        if (keys.length > 0 && usable.length === 0 && !told) {
            told = true;
            console.warn(
                "[uptime] AUTH_SECRET is not the one this database was used with. Everyone has to sign in again, and a mail password saved in the app has to be entered again. Nothing was deleted: with the old secret back, the old sign-ins work again, and so does a mail password that was not entered again.",
            );
        }
        return usable;
    };
    /** The key being stored. A new try stores the same one, so a try that arrives late adds no row. */
    let mine: Jwk | undefined;
    const makeKey = async (key: Omit<Jwk, "id">, ctx: GenericEndpointContext) => {
        // Chosen before the look: an old try that ends after it has stored this very key.
        const made = (mine ??= { ...key, id: crypto.randomUUID() });
        const [usable] = await getJwks(ctx);
        if (!usable)
            await (db as any).transaction(async (tx: any) => {
                // Else a try behind a locked table keeps its connection, and the next ones take the rest of them.
                // And one whose link died before the commit keeps the row, and every next try waits for it.
                await tx.execute(sql.raw(`SET LOCAL statement_timeout = ${KEY_MS}`));
                await tx.execute(
                    sql.raw(`SET LOCAL idle_in_transaction_session_timeout = ${KEY_MS}`),
                );
                await tx.insert(schema.jwks).values(made).onConflictDoNothing();
            });
        mine = undefined;
        return usable ?? made;
    };
    return {
        getJwks,
        // Anyone can make us look for a key, with a made-up token. So a crowd that finds none makes one, not one each.
        // They all wait for it, so not for ever.
        createJwk: (key, ctx) => {
            if (making) return making;
            const limit = Promise.withResolvers<never>();
            const timer = setTimeout(
                () => limit.reject(new Error("the new signing key could not be stored in time")),
                KEY_MS,
            );
            return (making = Promise.race([makeKey(key, ctx), limit.promise]).finally(() => {
                clearTimeout(timer);
                making = undefined;
            }));
        },
    };
}

/**
 * better-auth's `jwt` signs a token into the `set-auth-jwt` header of every session lookup. Only a caller over HTTP
 * can read it, so our own lookup, which every signed-in request makes, goes without.
 */
const sessionTokens = (db: unknown) => {
    const plugin = jwt({ adapter: signingKeys(db) });
    const after = plugin.hooks.after.map((hook) => ({
        ...hook,
        matcher: (context: Parameters<typeof hook.matcher>[0]) =>
            context.request !== undefined && hook.matcher(context),
    }));
    return { ...plugin, hooks: { ...plugin.hooks, after } };
};

function buildAuth({ db, secret, baseURL, sendMail, selfHosted = false }: AuthOptions) {
    let signUpOpen = false;
    const auth = betterAuth({
        baseURL,
        secret,
        // Another better-auth app on a parent domain would otherwise send a cookie with our name, and the first one wins.
        advanced: { cookiePrefix: "uptime-kit" },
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
                    subject: "Reset your Wakebird password",
                    text: `Someone asked to reset the password of this account. To choose a new one, open this link within an hour:\n\n${url}\n\nIf it was not you, ignore this email: the password stays as it is.`,
                });
            },
        },
        plugins: [
            passkey({ rpName: "Wakebird" }),
            organization({
                ac,
                roles,
                allowUserToCreateOrganization: false,
                sendInvitationEmail: async ({
                    id,
                    email,
                    organization,
                    inviter,
                    invitation: sent,
                }) => {
                    // Sent again by somebody else, it is theirs now, and does not end with the first sender.
                    if (sent.inviterId !== inviter.user.id)
                        await (db as any)
                            .update(invitation)
                            .set({ inviterId: inviter.user.id })
                            .where(eq(invitation.id, id));
                    await sendMail({
                        to: email,
                        subject: `${inviter.user.name} invited you to ${organization.name} on Wakebird`,
                        text: `${inviter.user.name} invited you to join ${organization.name}. Sign in, or create an account with this email address, and open this link:\n\n${baseURL}/invite/${id}\n\nIf you do not know them, ignore this email.`,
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
            sessionTokens(db),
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
                // Checked again here: the sender may have lost the right before we ended invitations.
                if (ctx.path === "/organization/accept-invitation")
                    await endInvitations(db, eq(invitation.id, String(ctx.body?.invitationId)));
                if (ctx.path === "/organization/get-invitation")
                    await endInvitations(db, eq(invitation.id, String(ctx.query?.id)));
                // One that should have ended would make Better Auth say that the person is already invited.
                if (ctx.path === "/organization/invite-member")
                    await endInvitations(db, invitedAs(ctx.body?.email));
                if (!selfHosted || signUpOpen || ctx.path !== "/sign-up/email") return;
                const email = String((ctx.body as { email?: unknown } | undefined)?.email ?? "")
                    .trim()
                    .toLowerCase();
                const sameEmail = invitedAs(email);
                await endInvitations(db, sameEmail);
                const [invited] = await (db as any)
                    .select({ id: invitation.id })
                    .from(invitation)
                    .where(
                        and(
                            sameEmail,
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
            after: createAuthMiddleware(async (ctx) => {
                if (!MEMBER_CHANGES.has(ctx.path)) return;
                const changed = ctx.context.returned as any;
                const { userId, organizationId } = changed?.member ?? changed ?? {};
                if (userId && organizationId)
                    await endInvitations(
                        db,
                        and(
                            eq(invitation.inviterId, userId),
                            eq(invitation.organizationId, organizationId),
                        ),
                    );
            }),
        },
        databaseHooks: {
            user: {
                create: {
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
