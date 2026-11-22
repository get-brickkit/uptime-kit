import { createBrickClient } from "@brickkit/core/client";
import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { Effect, Schema } from "effect";
import { Command, Navigation } from "foldkit";
import { contract } from "../_brick/contract";
import { Message } from "./model";
import { ApiKey, Passkey } from "./schemas";

// Every Command is an Effect over the typed client, or over Better Auth's routes, that ends in a Message.
// A failure is a Message too, tagged with the `scope` that failed, so one failed request marks itself and nothing else.

// Built on use, so tests can import this file without a browser.
const api = () => createBrickClient({ baseUrl: location.origin, contract });

/** What a failed call says, and whether it means the session is gone. */
export function describe(cause: unknown): { error: string; unauthorized: boolean } {
    const e = ((cause as { cause?: unknown })?.cause ?? cause) as {
        name?: string;
        message?: string;
        status?: number;
        errors?: { path?: string; message?: string }[];
    };
    if (e?.name === "ActionExecutionError")
        return { error: e.message ?? "The request failed", unauthorized: e.status === 401 };
    if (e?.name === "ValidationError") {
        const first = e.errors?.[0];
        return {
            error: first
                ? `${(first.path ?? "").replace(/^\//, "")} ${first.message ?? ""}`.trim()
                : "Check the values and try again",
            unauthorized: false,
        };
    }
    return { error: e instanceof Error ? e.message : String(e), unauthorized: false };
}

const failed = (scope: string) => (cause: unknown) =>
    Effect.succeed(Message.FailedRequest({ scope, ...describe(cause) }));

const call = <A>(run: () => Promise<A>) => Effect.tryPromise(run);

/** Better Auth answers `{ message }` with a 4xx status when it refuses. */
async function authRequest(path: string, body?: unknown) {
    const response = await fetch(`/api/auth/${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: body === undefined ? {} : { "content-type": "application/json" },
        credentials: "same-origin",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    const json = text ? JSON.parse(text) : null;
    if (!response.ok)
        throw Object.assign(new Error(json?.message ?? `Request failed (${response.status})`), {
            status: response.status,
        });
    return json;
}

/** The signed OAuth request an MCP client's browser trip put in the address, so sign-in and consent can finish it. */
const oauthQuery = (): string | undefined => {
    const query = location.search.slice(1);
    return new URLSearchParams(query).has("sig") ? query : undefined;
};

/** Better Auth ends a step of that flow with `{ redirect: true, url }`. */
const redirectOf = (json: { redirect?: boolean; url?: unknown } | null): string | null =>
    json?.redirect === true && typeof json.url === "string" ? json.url : null;

const userOf = (json: { user?: { id: string; email: string; name: string } } | null) =>
    json?.user ? { id: json.user.id, email: json.user.email, name: json.user.name } : null;

// SESSION

export const LoadSession = Command.define("LoadSession", {
    messages: [Message.LoadedSession, Message.FailedRequest],
    execute: call(() => authRequest("get-session")).pipe(
        Effect.map((json) => Message.LoadedSession({ user: userOf(json) })),
        Effect.catch(failed("session")),
    ),
});

export const SignIn = Command.define("SignIn", {
    args: { email: Schema.String, password: Schema.String },
    messages: [Message.SucceededAuth, Message.CompletedOAuthStep, Message.FailedRequest],
    execute: ({ email, password }) =>
        call(() =>
            authRequest("sign-in/email", { email, password, oauth_query: oauthQuery() }),
        ).pipe(
            Effect.map((json) => {
                const user = userOf(json);
                const href = redirectOf(json);
                if (href) return Message.CompletedOAuthStep({ href });
                return user
                    ? Message.SucceededAuth({ user })
                    : Message.FailedRequest({
                          scope: "form:signin",
                          error: "Sign-in failed",
                          unauthorized: false,
                      });
            }),
            // A wrong password is a 401 here, but it is not a lost session.
            Effect.catch((cause) =>
                Effect.succeed(
                    Message.FailedRequest({
                        scope: "form:signin",
                        error: describe(cause).error,
                        unauthorized: false,
                    }),
                ),
            ),
        ),
});

export const SignUp = Command.define("SignUp", {
    args: { name: Schema.String, email: Schema.String, password: Schema.String },
    messages: [Message.SucceededAuth, Message.FailedRequest],
    execute: (body) =>
        call(() => authRequest("sign-up/email", body)).pipe(
            Effect.map((json) => {
                const user = userOf(json);
                return user
                    ? Message.SucceededAuth({ user })
                    : Message.FailedRequest({
                          scope: "form:signup",
                          error: "Sign-up failed",
                          unauthorized: false,
                      });
            }),
            Effect.catch((cause) =>
                Effect.succeed(
                    Message.FailedRequest({
                        scope: "form:signup",
                        error: describe(cause).error,
                        unauthorized: false,
                    }),
                ),
            ),
        ),
});

/** What a failed passkey or reset request says. A closed or timed-out browser prompt is a NotAllowedError. */
const authError = (scope: string) => (cause: unknown) => {
    const inner = ((cause as { cause?: unknown })?.cause ?? cause) as { name?: string };
    return Effect.succeed(
        Message.FailedRequest({
            scope,
            error:
                inner?.name === "NotAllowedError"
                    ? "The passkey prompt was closed or timed out."
                    : describe(cause).error,
            unauthorized: false,
        }),
    );
};

/** Asks the browser for a passkey of this site, and signs in with it. */
export const SignInWithPasskey = Command.define("SignInWithPasskey", {
    messages: [Message.SucceededAuth, Message.CompletedOAuthStep, Message.FailedRequest],
    execute: call(async () => {
        const optionsJSON = await authRequest("passkey/generate-authenticate-options");
        const response = await startAuthentication({ optionsJSON });
        const verified = await authRequest("passkey/verify-authentication", {
            response,
            oauth_query: oauthQuery(),
        });
        const href = redirectOf(verified);
        return href ?? userOf(await authRequest("get-session"));
    }).pipe(
        Effect.map((user) =>
            typeof user === "string"
                ? Message.CompletedOAuthStep({ href: user })
                : user
                  ? Message.SucceededAuth({ user })
                  : Message.FailedRequest({
                        scope: "form:signin",
                        error: "Sign-in failed",
                        unauthorized: false,
                    }),
        ),
        Effect.catch(authError("form:signin")),
    ),
});

/** Makes a passkey for the signed-in account, on this device or a security key. */
export const AddPasskey = Command.define("AddPasskey", {
    messages: [Message.CompletedAddPasskey, Message.FailedRequest],
    execute: call(async () => {
        const optionsJSON = await authRequest("passkey/generate-register-options");
        const response = await startRegistration({ optionsJSON });
        await authRequest("passkey/verify-registration", { response });
    }).pipe(Effect.as(Message.CompletedAddPasskey()), Effect.catch(authError("passkey"))),
});

/** Emails a reset link. The answer is the same whether or not the address has an account. */
export const RequestPasswordReset = Command.define("RequestPasswordReset", {
    args: { email: Schema.String },
    messages: [Message.SentPasswordReset, Message.FailedRequest],
    execute: ({ email }) =>
        call(() =>
            authRequest("request-password-reset", {
                email,
                redirectTo: `${location.origin}/reset-password`,
            }),
        ).pipe(Effect.as(Message.SentPasswordReset()), Effect.catch(authError("form:forgot"))),
});

/** Sets a new password with the token the reset link put in the address. */
export const ResetPassword = Command.define("ResetPassword", {
    args: { newPassword: Schema.String },
    messages: [Message.CompletedPasswordReset, Message.FailedRequest],
    execute: ({ newPassword }) =>
        call(() => {
            const token = new URL(location.href).searchParams.get("token");
            if (!token) throw new Error("This link is not valid. Ask for a new one.");
            return authRequest("reset-password", { newPassword, token });
        }).pipe(Effect.as(Message.CompletedPasswordReset()), Effect.catch(authError("form:reset"))),
});

export const SignOut = Command.define("SignOut", {
    messages: [Message.CompletedSignOut],
    execute: call(() => authRequest("sign-out", {})).pipe(
        Effect.ignore,
        Effect.as(Message.CompletedSignOut()),
    ),
});

// READS

export const LoadMonitors = Command.define("LoadMonitors", {
    messages: [Message.LoadedMonitors, Message.FailedRequest],
    execute: call(() => api().uptime.overview()).pipe(
        Effect.map((overview) => Message.LoadedMonitors({ monitors: overview.monitors })),
        Effect.catch(failed("overview")),
    ),
});

/** The organization the caller works in, as the server resolves it: the session's choice while it is still theirs. */
export const LoadWorkspace = Command.define("LoadWorkspace", {
    messages: [Message.LoadedWorkspace, Message.FailedRequest],
    execute: call(() => api().uptime.workspace()).pipe(
        Effect.map((workspace) => Message.LoadedWorkspace({ workspace })),
        Effect.catch(failed("workspace")),
    ),
});

/** Which edition the server is, so a self-hosted one opens on sign-in. Needs no account. */
export const LoadInstance = Command.define("LoadInstance", {
    messages: [Message.LoadedInstance, Message.FailedRequest],
    execute: call(() => api().uptime.instance({ host: location.host })).pipe(
        Effect.map((instance) => Message.LoadedInstance({ instance })),
        Effect.catch(failed("instance")),
    ),
});

/** Looks up the domain's TXT record on the server. A miss is an answer, not a failure. */
export const VerifyDomain = Command.define("VerifyDomain", {
    args: { pageId: Schema.String },
    messages: [Message.VerifiedDomain, Message.FailedRequest],
    execute: ({ pageId }) =>
        call(() => api().uptime.verifyPageDomain({ id: pageId })).pipe(
            Effect.map((result) => Message.VerifiedDomain({ pageId, ...result })),
            Effect.catch(failed(`domain:${pageId}`)),
        ),
});

export const LoadSmtp = Command.define("LoadSmtp", {
    messages: [Message.LoadedSmtp, Message.FailedRequest],
    execute: call(() => api().uptime.smtpSettings()).pipe(
        Effect.map((smtp) => Message.LoadedSmtp({ smtp })),
        Effect.catch(failed("smtp")),
    ),
});

/** Sends a test email to the caller. Its answer is shown like a channel test, under the id `smtp`. */
export const TestSmtp = Command.define("TestSmtp", {
    messages: [Message.SucceededTestChannel, Message.FailedRequest],
    execute: call(() => api().uptime.smtpTest({})).pipe(
        Effect.map((result) => Message.SucceededTestChannel({ id: "smtp", ...result })),
        Effect.catch(failed("test:smtp")),
    ),
});

export const LoadTeam = Command.define("LoadTeam", {
    args: { orgId: Schema.String },
    messages: [Message.LoadedTeam, Message.FailedRequest],
    execute: ({ orgId }) =>
        call(() =>
            authRequest(
                `organization/get-full-organization?organizationId=${encodeURIComponent(orgId)}`,
            ),
        ).pipe(
            Effect.map((org) =>
                Message.LoadedTeam({
                    team: {
                        members: org.members.map((m: any) => ({
                            id: m.id,
                            userId: m.userId,
                            role: m.role,
                            name: m.user.name,
                            email: m.user.email,
                        })),
                        invitations: org.invitations
                            .filter((i: any) => i.status === "pending")
                            .map((i: any) => ({
                                id: i.id,
                                email: i.email,
                                role: i.role ?? "member",
                            })),
                    },
                }),
            ),
            Effect.catch(failed("team")),
        ),
});

/** The signed-in account's passkeys. */
export const LoadPasskeys = Command.define("LoadPasskeys", {
    messages: [Message.LoadedPasskeys, Message.FailedRequest],
    execute: call(() => authRequest("passkey/list-user-passkeys")).pipe(
        Effect.map((rows: any[]) =>
            Message.LoadedPasskeys({
                passkeys: rows.map((p): Passkey => ({
                    id: p.id,
                    name: p.name ?? null,
                    createdAt: String(p.createdAt),
                })),
            }),
        ),
        Effect.catch(failed("passkeys")),
    ),
});

/** The organization's API keys. Better Auth refuses anyone who is not an owner or admin of it. */
export const LoadApiKeys = Command.define("LoadApiKeys", {
    args: { orgId: Schema.String },
    messages: [Message.LoadedApiKeys, Message.FailedRequest],
    execute: ({ orgId }) =>
        call(() => authRequest(`api-key/list?organizationId=${encodeURIComponent(orgId)}`)).pipe(
            Effect.map((json) =>
                Message.LoadedApiKeys({
                    apiKeys: (json.apiKeys as any[])
                        .map((k): ApiKey => ({
                            id: k.id,
                            name: k.name ?? null,
                            start: k.start ?? null,
                            createdAt: String(k.createdAt),
                            lastRequest: k.lastRequest ? String(k.lastRequest) : null,
                            expiresAt: k.expiresAt ? String(k.expiresAt) : null,
                            write: Boolean(k.permissions?.monitors?.includes("write")),
                        }))
                        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
                }),
            ),
            Effect.catch(failed("apikeys")),
        ),
});

/** Makes a key. Its secret comes back once, here, and nowhere after. */
export const CreateApiKey = Command.define("CreateApiKey", {
    args: { payload: Schema.Unknown },
    messages: [Message.CreatedApiKey, Message.FailedRequest],
    execute: ({ payload }) =>
        call(() => api().uptime.createApiKey(payload as any)).pipe(
            Effect.map((made) => Message.CreatedApiKey({ name: made.name, secret: made.key })),
            Effect.catch(failed("form:apikey")),
        ),
});

export const CopyText = Command.define("CopyText", {
    args: { id: Schema.String, text: Schema.String },
    messages: [Message.CompletedCopy, Message.FailedRequest],
    execute: ({ id, text }) =>
        call(() => navigator.clipboard.writeText(text)).pipe(
            Effect.as(Message.CompletedCopy({ id })),
            Effect.catch(failed(`copy:${id}`)),
        ),
});

/** What the MCP client calls itself, for the consent screen. */
export const LoadOAuthClient = Command.define("LoadOAuthClient", {
    messages: [Message.LoadedOAuthClient, Message.FailedRequest],
    execute: call(() => {
        const id = new URLSearchParams(location.search).get("client_id") ?? "";
        return authRequest(`oauth2/public-client?client_id=${encodeURIComponent(id)}`);
    }).pipe(
        Effect.map((json) =>
            Message.LoadedOAuthClient({ name: json?.client_name ?? json?.name ?? "" }),
        ),
        Effect.catch(failed("oauth")),
    ),
});

/** Allows or refuses the MCP client, then follows Better Auth back to it. */
export const AnswerConsent = Command.define("AnswerConsent", {
    args: { accept: Schema.Boolean },
    messages: [Message.CompletedOAuthStep, Message.FailedRequest],
    execute: ({ accept }) =>
        call(() =>
            authRequest("oauth2/consent", { accept, oauth_query: location.search.slice(1) }),
        ).pipe(
            Effect.flatMap((json) => {
                const href = redirectOf(json);
                return href
                    ? Effect.succeed(Message.CompletedOAuthStep({ href }))
                    : Effect.fail(
                          new Error(
                              "The sign-in request is no longer valid. Start again from your app.",
                          ),
                      );
            }),
            Effect.catch(failed("oauth")),
        ),
});

/** An invitation for the signed-in account. The server refuses one for another address. */
export const LoadInvite = Command.define("LoadInvite", {
    args: { id: Schema.String },
    messages: [Message.LoadedInvite, Message.FailedRequest],
    execute: ({ id }) =>
        call(() => authRequest(`organization/get-invitation?id=${encodeURIComponent(id)}`)).pipe(
            Effect.map((i) =>
                Message.LoadedInvite({
                    invite: { id: i.id, orgName: i.organizationName, email: i.email, role: i.role },
                }),
            ),
            Effect.catch(failed("invite")),
        ),
});

export const LoadDetail = Command.define("LoadDetail", {
    args: { id: Schema.String },
    messages: [Message.LoadedDetail, Message.FailedRequest],
    execute: ({ id }) =>
        call(() => api().uptime.monitorDetail({ id })).pipe(
            Effect.map((detail) => Message.LoadedDetail({ id, detail })),
            Effect.catch(failed(`detail:${id}`)),
        ),
});

export const LoadAdmin = Command.define("LoadAdmin", {
    messages: [Message.LoadedAdmin, Message.FailedRequest],
    execute: Effect.all(
        [
            call(() => api().uptime.channel.list({ limit: 100 })),
            call(() => api().uptime.statusPage.list({ limit: 100 })),
            call(() =>
                api().uptime.statusPost.list({
                    limit: 100,
                    orderBy: [{ field: "createdAt", direction: "desc" }],
                }),
            ),
            call(() =>
                api().uptime.maintenance.list({
                    limit: 100,
                    orderBy: [{ field: "startsAt", direction: "desc" }],
                }),
            ),
        ],
        { concurrency: 4 },
    ).pipe(
        Effect.map(([channels, pages, posts, windows]) =>
            Message.LoadedAdmin({
                channels: channels.items,
                pages: pages.items,
                posts: posts.items,
                windows: windows.items,
            }),
        ),
        Effect.catch(failed("admin")),
    ),
});

const unlockKey = (slug: string) => `uptime-kit.unlock.${slug}`;

/** The token a right password bought, kept for this tab only. Blocked storage means asking again on reload. */
const savedToken = (slug: string): string | undefined => {
    try {
        return sessionStorage.getItem(unlockKey(slug)) ?? undefined;
    } catch {
        return undefined;
    }
};

export const LoadPublic = Command.define("LoadPublic", {
    args: { slug: Schema.String },
    messages: [Message.LoadedPublic, Message.FailedPublic],
    execute: ({ slug }) =>
        call(() => api().uptime.publicStatus({ slug, token: savedToken(slug) })).pipe(
            Effect.map((page) => Message.LoadedPublic({ page })),
            Effect.catch((cause) =>
                Effect.succeed(
                    Message.FailedPublic({
                        notFound: (cause as { cause?: { status?: number } })?.cause?.status === 404,
                    }),
                ),
            ),
        ),
});

/** Trades a locked page's password for a token, and keeps the token for this tab. */
export const UnlockPage = Command.define("UnlockPage", {
    args: { slug: Schema.String, password: Schema.String },
    messages: [Message.UnlockedPage, Message.FailedRequest],
    execute: ({ slug, password }) =>
        call(async () => {
            const { token } = await api().uptime.unlockPage({ slug, password });
            try {
                sessionStorage.setItem(unlockKey(slug), token);
            } catch {
                // The page opens now and asks again after a reload.
            }
            return Message.UnlockedPage({ slug });
        }).pipe(Effect.catch(failed("unlock"))),
});

// ACTIONS

export const CheckMonitor = Command.define("CheckMonitor", {
    args: { id: Schema.String },
    messages: [Message.SucceededCheck, Message.FailedRequest],
    execute: ({ id }) =>
        call(() => api().uptime.check({ id })).pipe(
            Effect.map(() => Message.SucceededCheck({ id })),
            Effect.catch(failed(`check:${id}`)),
        ),
});

/** Makes a webhook channel's signing secret. It comes back once, here, and nowhere after. */
export const SignChannel = Command.define("SignChannel", {
    args: { id: Schema.String, name: Schema.String },
    messages: [Message.CreatedChannelSecret, Message.FailedRequest],
    execute: ({ id, name }) =>
        call(() => api().uptime.rotateChannelSecret({ id })).pipe(
            Effect.map((made) =>
                Message.CreatedChannelSecret({
                    name: `Signing secret of ${name}`,
                    secret: made.secret,
                }),
            ),
            Effect.catch(failed(`sign:${id}`)),
        ),
});

export const TestChannel = Command.define("TestChannel", {
    args: { id: Schema.String },
    messages: [Message.SucceededTestChannel, Message.FailedRequest],
    execute: ({ id }) =>
        call(() => api().uptime.testChannel({ id })).pipe(
            Effect.map((result) => Message.SucceededTestChannel({ id, ...result })),
            Effect.catch(failed(`test:${id}`)),
        ),
});

// IMPORT

/** Reads the chosen file (or the pasted text, or a Checkmate login) on the server and says what it holds. The file stays in the input, not the Model. */
export const PreviewImport = Command.define("PreviewImport", {
    args: {
        source: Schema.String,
        text: Schema.String,
        baseUrl: Schema.String,
        email: Schema.String,
        password: Schema.String,
    },
    messages: [Message.LoadedImportPreview, Message.FailedRequest],
    execute: ({ source, text, baseUrl, email, password }) =>
        call(async () => {
            const input = document.getElementById("import-file") as HTMLInputElement | null;
            const file = input?.files?.[0];
            if (!file && text === "" && baseUrl === "")
                throw new Error("Choose a file, or paste its text, to import.");
            return api().uptime.importPreview({
                source: source as "uptime-kuma" | "gatus" | "checkmate",
                ...(file ? { file } : text !== "" ? { text } : { baseUrl, email, password }),
            });
        }).pipe(
            Effect.map((preview) => Message.LoadedImportPreview({ preview })),
            Effect.catch(failed("import:preview")),
        ),
});

export const ApplyImport = Command.define("ApplyImport", {
    args: { token: Schema.String },
    messages: [Message.LoadedImportReport, Message.FailedRequest],
    execute: ({ token }) =>
        call(() => api().uptime.importApply({ token })).pipe(
            Effect.map((report) => Message.LoadedImportReport({ report })),
            Effect.catch(failed("import:apply")),
        ),
});

/** Every write goes through this one Command: `op` names it, `scope` is the key a failure marks. */
const mutations: Record<string, (p: any) => Promise<unknown>> = {
    createMonitor: (p) => api().uptime.monitor.create(p),
    updateMonitor: ({ id, data }) => api().uptime.monitor.update({ id, data }),
    deleteMonitor: ({ id }) => api().uptime.monitor.delete({ id }),
    createChannel: (p) => api().uptime.channel.create(p),
    deleteChannel: ({ id }) => api().uptime.channel.delete({ id }),
    createPage: (p) => api().uptime.statusPage.create(p),
    updatePage: ({ id, data }) => api().uptime.statusPage.update({ id, data }),
    deletePage: ({ id }) => api().uptime.statusPage.delete({ id }),
    createPost: (p) => api().uptime.statusPost.create(p),
    updatePost: ({ id, data }) => api().uptime.statusPost.update({ id, data }),
    deletePost: ({ id }) => api().uptime.statusPost.delete({ id }),
    createWindow: (p) => api().uptime.maintenance.create(p),
    updateWindow: ({ id, data }) => api().uptime.maintenance.update({ id, data }),
    deleteWindow: ({ id }) => api().uptime.maintenance.delete({ id }),
    // Better Auth's organization routes check the caller's role themselves.
    inviteMember: (p) => authRequest("organization/invite-member", p),
    updateRole: (p) => authRequest("organization/update-member-role", p),
    removeMember: (p) => authRequest("organization/remove-member", p),
    cancelInvitation: (p) => authRequest("organization/cancel-invitation", p),
    acceptInvite: ({ id }) => authRequest("organization/accept-invitation", { invitationId: id }),
    declineInvite: ({ id }) => authRequest("organization/reject-invitation", { invitationId: id }),
    updateProfile: (p) => authRequest("update-user", p),
    changePassword: (p) => authRequest("change-password", p),
    deletePasskey: (p) => authRequest("passkey/delete-passkey", p),
    revokeOthers: () => authRequest("revoke-other-sessions", {}),
    revokeKey: ({ id }) => authRequest("api-key/delete", { keyId: id }),
    saveSmtp: (p) => api().uptime.saveSmtpSettings(p),
    setPageDomain: (p) => api().uptime.setPageDomain(p),
    setPagePassword: (p) => api().uptime.setPagePassword(p),
    setMonitorBadges: (p) => api().uptime.setMonitorBadges(p),
    switchOrg: ({ id }) => authRequest("organization/set-active", { organizationId: id }),
};

export const RunMutation = Command.define("RunMutation", {
    args: { op: Schema.String, scope: Schema.String, payload: Schema.Unknown },
    messages: [Message.SucceededMutation, Message.FailedRequest],
    execute: ({ op, scope, payload }) =>
        call(() => mutations[op]!(payload)).pipe(
            Effect.map(() => Message.SucceededMutation({ op, scope })),
            Effect.catch(failed(scope)),
        ),
});

// NAVIGATION

const SIDEBAR_KEY = "uptime-kit.sidebar";

/** The folded sidebar is kept per browser; storage can be blocked, so a failure only means it is forgotten. */
export const readCollapsed = (): boolean => {
    try {
        return localStorage.getItem(SIDEBAR_KEY) === "collapsed";
    } catch {
        return false;
    }
};

export const SaveSidebar = Command.define("SaveSidebar", {
    args: { collapsed: Schema.Boolean },
    messages: [Message.SavedSidebar],
    execute: ({ collapsed }) =>
        Effect.sync(() => {
            try {
                localStorage.setItem(SIDEBAR_KEY, collapsed ? "collapsed" : "open");
            } catch {
                // Blocked storage: the choice lasts until the page closes.
            }
            return Message.SavedSidebar();
        }),
});

export const Navigate = Command.define("Navigate", {
    args: { href: Schema.String },
    messages: [Message.CompletedNavigate],
    execute: ({ href }) =>
        Navigation.pushUrl(href).pipe(
            // A new page starts at its top; Back and Forward keep the browser's own restore.
            Effect.tap(() =>
                Effect.sync(() => {
                    if (href.includes("#")) return;
                    window.scrollTo(0, 0);
                    document.querySelector(".app-body")?.scrollTo(0, 0);
                }),
            ),
            Effect.as(Message.CompletedNavigate()),
        ),
});

/** Swaps the current address for another, so Back skips the one that only redirects. */
export const Replace = Command.define("Replace", {
    args: { href: Schema.String },
    messages: [Message.CompletedNavigate],
    execute: ({ href }) => Navigation.replaceUrl(href).pipe(Effect.as(Message.CompletedNavigate())),
});

export const LoadHref = Command.define("LoadHref", {
    args: { href: Schema.String },
    messages: [Message.CompletedNavigate],
    execute: ({ href }) => Navigation.load(href).pipe(Effect.as(Message.CompletedNavigate())),
});
