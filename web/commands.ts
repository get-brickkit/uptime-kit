import { createBrickClient } from "@brickkit/core/client";
import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { Effect, Option, Schema } from "effect";
import { Command, Dom, Navigation } from "foldkit";
import { contract } from "../_brick/contract";
import { Message } from "./model";
import { ApiKey, Passkey, type Channel } from "./schemas";

export const api = () => createBrickClient({ baseUrl: location.origin, contract });

export type SavedMonitor = Awaited<
    ReturnType<ReturnType<typeof api>["uptime"]["monitor"]["update"]>
>;

export function describe(cause: unknown): { error: string; unauthorized: boolean } {
    const e = ((cause as { cause?: unknown })?.cause ?? cause) as {
        name?: string;
        message?: string;
        status?: number;
        errors?: { path?: string; message?: string }[];
        code?: string;
        details?: { retryAfterSeconds?: number };
    };
    if (e?.code === "RATE_LIMITED" && e.details?.retryAfterSeconds) {
        const minutes = Math.ceil(e.details.retryAfterSeconds / 60);
        return {
            error: `Too many tries. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`,
            unauthorized: false,
        };
    }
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
    // Better Auth also answers 401 to a wrong password or a missing right. Only this code says there is no session.
    const unauthorized = e?.status === 401 && e.code === "UNAUTHORIZED";
    return { error: e instanceof Error ? e.message : String(e), unauthorized };
}

const failed = (scope: string) => (cause: unknown) =>
    Effect.succeed(Message.FailedRequest({ scope, ...describe(cause) }));

/** For a request that changes something: a person whose session ended is told that it was not saved. */
const failedChange = (scope: string) => (cause: unknown) =>
    Effect.succeed(Message.FailedRequest({ scope, ...describe(cause), change: true }));

const call = <A>(run: () => Promise<A>) => Effect.tryPromise(run);

async function authRequest(path: string, body?: unknown, headers: Record<string, string> = {}) {
    const response = await fetch(`/api/auth/${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: body === undefined ? headers : { "content-type": "application/json", ...headers },
        credentials: "same-origin",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    const json = text ? JSON.parse(text) : null;
    if (!response.ok)
        throw Object.assign(new Error(json?.message ?? `Request failed (${response.status})`), {
            status: response.status,
            code: json?.code,
        });
    return json;
}

/** An agent's signed request in the address of the sign-in page, without what a failed provider sign-in added. */
export const signedQuery = (search: string): string | undefined => {
    const query = new URLSearchParams(search);
    query.delete("error");
    query.delete("error_description");
    return query.has("sig") ? query.toString() : undefined;
};
const oauthQuery = () => signedQuery(location.search);

const redirectOf = (json: { redirect?: boolean; url?: unknown } | null): string | null =>
    json?.redirect === true && typeof json.url === "string" ? json.url : null;

const userOf = (json: { user?: { id: string; email: string; name: string } } | null) =>
    json?.user ? { id: json.user.id, email: json.user.email, name: json.user.name } : null;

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

/** A closed or timed-out browser prompt is a NotAllowedError. */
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

const setupToken = () => location.hash.slice(1);

export const SignInWithProvider = Command.define("SignInWithProvider", {
    args: {
        provider: Schema.String,
        returnTo: Schema.NullOr(Schema.String),
        selfHosted: Schema.Boolean,
        team: Schema.String,
    },
    messages: [Message.CompletedOAuthStep, Message.FailedRequest],
    execute: ({ provider, returnTo, selfHosted, team }) =>
        call(() => {
            const here = location.pathname;
            const setup = here === "/setup";
            const agent = oauthQuery();
            const wayIn = ["/", "/signin", "/signup", "/setup"].includes(here);
            const back = wayIn ? (returnTo ?? "/") : here;
            return authRequest(
                "sign-in/social",
                {
                    provider,
                    callbackURL: back,
                    // A self-hosted server takes up a new person's invitation itself: nothing left to accept.
                    newUserCallbackURL: selfHosted && back.startsWith("/invite/") ? "/" : back,
                    errorCallbackURL: wayIn
                        ? (returnTo ?? (agent ? `/signin?${agent}` : "/signin"))
                        : agent
                          ? `${here}?${agent}`
                          : here,
                    oauth_query: agent,
                    ...(setup ? { additionalData: { team } } : {}),
                },
                setup ? { "x-wakebird-setup": setupToken() } : {},
            );
        }).pipe(
            Effect.map((json) => Message.CompletedOAuthStep({ href: String(json.url) })),
            Effect.catch(authError("form:provider")),
        ),
});

export const LinkProvider = Command.define("LinkProvider", {
    args: { provider: Schema.String },
    messages: [Message.CompletedOAuthStep, Message.FailedRequest],
    execute: ({ provider }) =>
        call(() =>
            authRequest("link-social", {
                provider,
                callbackURL: "/settings/profile",
                errorCallbackURL: "/settings/profile",
            }),
        ).pipe(
            Effect.map((json) => Message.CompletedOAuthStep({ href: String(json.url) })),
            Effect.catch(failedChange("form:provider")),
        ),
});

export const LoadAccounts = Command.define("LoadAccounts", {
    messages: [Message.LoadedAccounts, Message.FailedRequest],
    execute: call(() => authRequest("list-accounts")).pipe(
        Effect.map((rows: any[]) =>
            Message.LoadedAccounts({
                accounts: rows.map((a) => ({
                    id: a.id,
                    providerId: a.providerId,
                    accountId: a.accountId,
                })),
            }),
        ),
        Effect.catch(failed("methods:list")),
    ),
});

export const CheckSetupLink = Command.define("CheckSetupLink", {
    messages: [Message.CheckedSetupLink, Message.FailedRequest],
    execute: call(async () => {
        const token = setupToken();
        return token !== "" && (await api().uptime.checkSetupLink({ token })).valid;
    }).pipe(
        Effect.map((works) => Message.CheckedSetupLink({ works })),
        Effect.catch(failed("form:setup")),
    ),
});

export const CreateFirstAccount = Command.define("CreateFirstAccount", {
    args: {
        name: Schema.String,
        email: Schema.String,
        password: Schema.String,
        team: Schema.String,
    },
    messages: [Message.SucceededAuth, Message.FinishedSetup, Message.FailedRequest],
    execute: (body) =>
        call(async () => {
            const made = await api().uptime.setup({ token: setupToken(), ...body });
            const session = await authRequest("sign-in/email", {
                email: made.email,
                password: body.password,
            }).catch(() => null);
            return userOf(session);
        }).pipe(
            Effect.map((user) =>
                user
                    ? Message.SucceededAuth({ user })
                    : Message.FinishedSetup({ notice: "Your account is made. Sign in." }),
            ),
            Effect.catch((cause) => {
                const { error } = describe(cause);
                const status = ((cause as { cause?: { status?: number } }).cause ?? {}).status;
                return Effect.succeed(
                    status === 409
                        ? Message.FinishedSetup({ notice: error })
                        : Message.FailedRequest({
                              scope: "form:setup",
                              error,
                              unauthorized: false,
                          }),
                );
            }),
        ),
});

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

export const AddPasskey = Command.define("AddPasskey", {
    messages: [Message.CompletedAddPasskey, Message.FailedRequest],
    execute: call(async () => {
        const optionsJSON = await authRequest("passkey/generate-register-options");
        const response = await startRegistration({ optionsJSON });
        await authRequest("passkey/verify-registration", { response });
    }).pipe(
        Effect.as(Message.CompletedAddPasskey()),
        Effect.catch((cause) =>
            (describe(cause).unauthorized ? failedChange : authError)("passkey")(cause),
        ),
    ),
});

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

export const LoadMonitors = Command.define("LoadMonitors", {
    messages: [Message.LoadedMonitors, Message.FailedRequest],
    execute: call(() => api().uptime.overview()).pipe(
        Effect.map((overview) => Message.LoadedMonitors({ monitors: overview.monitors })),
        Effect.catch(failed("overview")),
    ),
});

export const LoadChannels = Command.define("LoadChannels", {
    messages: [Message.LoadedChannels, Message.FailedRequest],
    execute: call(() => api().uptime.channel.list({ limit: 100 })).pipe(
        Effect.map(({ items }) =>
            Message.LoadedChannels({ channels: items as readonly Channel[] }),
        ),
        Effect.catch(failed("channels")),
    ),
});

export const LoadLocations = Command.define("LoadLocations", {
    messages: [Message.LoadedLocations, Message.FailedRequest],
    execute: call(() => api().uptime.locations()).pipe(
        Effect.map(({ items }) => Message.LoadedLocations({ locations: items })),
        Effect.catch(failed("locations")),
    ),
});

export const AddLocation = Command.define("AddLocation", {
    args: { name: Schema.String, channelId: Schema.NullOr(Schema.String) },
    messages: [Message.CreatedLocation, Message.FailedRequest],
    execute: ({ name, channelId }) =>
        call(() => api().uptime.addLocation({ name, channelId })).pipe(
            Effect.map(({ command }) => Message.CreatedLocation({ name, command })),
            Effect.catch(failedChange("form:location")),
        ),
});

export const LoadWorkspace = Command.define("LoadWorkspace", {
    messages: [Message.LoadedWorkspace, Message.FailedRequest],
    execute: call(() => api().uptime.workspace()).pipe(
        Effect.map((workspace) => Message.LoadedWorkspace({ workspace })),
        Effect.catch(failed("workspace")),
    ),
});

export const LoadInstance = Command.define("LoadInstance", {
    messages: [Message.LoadedInstance, Message.FailedRequest],
    execute: call(() => api().uptime.instance({ host: location.host })).pipe(
        Effect.map((instance) => Message.LoadedInstance({ instance })),
        Effect.catch(failed("instance")),
    ),
});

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

export const CreateApiKey = Command.define("CreateApiKey", {
    args: { payload: Schema.Unknown },
    messages: [Message.CreatedApiKey, Message.FailedRequest],
    execute: ({ payload }) =>
        call(() => api().uptime.createApiKey(payload as any)).pipe(
            Effect.map((made) => Message.CreatedApiKey({ name: made.name, secret: made.key })),
            Effect.catch(failedChange("form:apikey")),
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
            call(() => api().uptime.locations()),
        ],
        { concurrency: 4 },
    ).pipe(
        Effect.map(([channels, pages, posts, windows, locations]) =>
            Message.LoadedAdmin({
                locations: locations.items,
                // Only a write may hold null: it takes a setting away.
                channels: channels.items as readonly Channel[],
                pages: pages.items,
                posts: posts.items,
                windows: windows.items,
            }),
        ),
        Effect.catch(failed("admin")),
    ),
});

const unlockKey = (slug: string) => `wakebird.unlock.${slug}`;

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

export const Subscribe = Command.define("Subscribe", {
    args: { slug: Schema.String, email: Schema.String },
    messages: [Message.Subscribed, Message.FailedRequest],
    execute: ({ slug, email }) =>
        call(() => api().uptime.subscribe({ slug, email, token: savedToken(slug) })).pipe(
            Effect.map(() => Message.Subscribed()),
            Effect.catch(failed("subscribe")),
        ),
});

export const LoadSubscribers = Command.define("LoadSubscribers", {
    args: { pageId: Schema.String },
    messages: [Message.LoadedSubscribers, Message.FailedRequest],
    execute: ({ pageId }) =>
        call(() => api().uptime.subscribers({ pageId })).pipe(
            Effect.map((list) => Message.LoadedSubscribers({ pageId, list })),
            Effect.catch(failed("subscribers")),
        ),
});

export const LoadPagePreview = Command.define("LoadPagePreview", {
    args: { pageId: Schema.String },
    messages: [Message.LoadedPagePreview, Message.FailedRequest],
    execute: ({ pageId }) =>
        call(() => api().uptime.previewStatusPage({ id: pageId })).pipe(
            Effect.map((page) => Message.LoadedPagePreview({ pageId, page })),
            Effect.catch(failed(`preview:${pageId}`)),
        ),
});

export const DownloadCsv = Command.define("DownloadCsv", {
    args: { name: Schema.String, text: Schema.String },
    messages: [Message.ExportedSubscribers],
    execute: ({ name, text }) =>
        Effect.sync(() => {
            const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
            const link = Object.assign(document.createElement("a"), { href: url, download: name });
            link.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            return Message.ExportedSubscribers();
        }),
});

export const UnlockPage = Command.define("UnlockPage", {
    args: { slug: Schema.String, password: Schema.String },
    messages: [Message.UnlockedPage, Message.FailedRequest],
    execute: ({ slug, password }) =>
        call(async () => {
            const { token } = await api().uptime.unlockPage({ slug, password });
            try {
                sessionStorage.setItem(unlockKey(slug), token);
            } catch {}
            return Message.UnlockedPage({ slug });
        }).pipe(Effect.catch(failed("unlock"))),
});

export const CheckMonitor = Command.define("CheckMonitor", {
    args: { id: Schema.String },
    messages: [Message.SucceededCheck, Message.FailedRequest],
    execute: ({ id }) =>
        call(() => api().uptime.check({ id })).pipe(
            Effect.map(() => Message.SucceededCheck({ id })),
            Effect.catch(failed(`check:${id}`)),
        ),
});

export const WaitForTyping = Command.define("WaitForTyping", {
    args: { url: Schema.String },
    messages: [Message.PausedTyping],
    execute: ({ url }) => Effect.sleep(500).pipe(Effect.as(Message.PausedTyping({ url }))),
});

export const LookAtPage = Command.define("LookAtPage", {
    args: { url: Schema.String },
    messages: [Message.LookedAtPage, Message.FailedLook],
    execute: ({ url }) =>
        call(() => api().uptime.lookAtStatusPage({ url })).pipe(
            Effect.map((page) => Message.LookedAtPage({ url, page })),
            Effect.catch((cause) =>
                Effect.succeed(Message.FailedLook({ url, ...describe(cause) })),
            ),
        ),
});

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
            Effect.catch(failedChange(`sign:${id}`)),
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

export const TestLocationMail = Command.define("TestLocationMail", {
    args: { id: Schema.String },
    messages: [Message.SucceededTestChannel, Message.FailedRequest],
    execute: ({ id }) =>
        call(() => api().uptime.testLocationMail({ id })).pipe(
            Effect.map(({ ok, error, partly }) =>
                Message.SucceededTestChannel({
                    id,
                    ok,
                    error:
                        error &&
                        `${partly ? "Not every owner got the test" : "Test failed"}: ${error}`,
                }),
            ),
            Effect.catch(failed(`test:${id}`)),
        ),
});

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
            Effect.catch(failedChange("import:apply")),
        ),
});

const mutations: Record<string, (p: any) => Promise<unknown>> = {
    createMonitor: (p) => api().uptime.monitor.create(p),
    saveLocation: (p) => api().uptime.saveLocation(p),
    deleteLocation: ({ id }) => api().uptime.removeLocation({ id }),
    updateMonitor: ({ id, data }) => api().uptime.monitor.update({ id, data }),
    deleteMonitor: ({ id }) => api().uptime.monitor.delete({ id }),
    createChannel: (p) => api().uptime.channel.create(p),
    updateChannel: ({ id, data }) => api().uptime.channel.update({ id, data }),
    saveAndTestChannel: ({ id, data }) => api().uptime.channel.update({ id, data }),
    deleteChannel: ({ id }) => api().uptime.channel.delete({ id }),
    createPage: (p) => api().uptime.statusPage.create(p),
    updatePage: ({ id, data }) => api().uptime.statusPage.update({ id, data }),
    deletePage: ({ id }) => api().uptime.statusPage.delete({ id }),
    createPost: (p) => api().uptime.statusPost.create(p),
    updatePost: ({ id, data }) => api().uptime.statusPost.update({ id, data }),
    deletePost: ({ id }) => api().uptime.statusPost.delete({ id }),
    deleteSubscriber: ({ id }) => api().uptime.removeSubscriber({ id }),
    createWindow: (p) => api().uptime.maintenance.create(p),
    updateWindow: ({ id, data }) => api().uptime.maintenance.update({ id, data }),
    deleteWindow: ({ id }) => api().uptime.maintenance.delete({ id }),
    inviteMember: (p) => authRequest("organization/invite-member", p),
    updateRole: (p) => authRequest("organization/update-member-role", p),
    removeMember: (p) => authRequest("organization/remove-member", p),
    cancelInvitation: (p) => authRequest("organization/cancel-invitation", p),
    acceptInvite: ({ id }) => authRequest("organization/accept-invitation", { invitationId: id }),
    declineInvite: ({ id }) => authRequest("organization/reject-invitation", { invitationId: id }),
    updateProfile: (p) => authRequest("update-user", p),
    changePassword: (p) => authRequest("change-password", p),
    deletePasskey: (p) => authRequest("passkey/delete-passkey", p),
    unlinkAccount: ({ id }) =>
        authRequest("unlink-account", { accountId: id }).catch((error: Error) => {
            // Removing a way in asks for a sign-in from the last day.
            if (error.message === "Session is not fresh")
                throw new Error("Sign out, sign in again, then remove it.");
            throw error;
        }),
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
            Effect.map((answer) => Message.SucceededMutation({ op, scope, answer })),
            Effect.catch(failedChange(scope)),
        ),
});

export const readClaimed = (): boolean => {
    if (typeof document === "undefined" || !/(^|; )wakebird_claimed=1/.test(document.cookie))
        return false;
    document.cookie = "wakebird_claimed=; path=/; max-age=0";
    return true;
};

const SIDEBAR_KEY = "wakebird.sidebar";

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
            } catch {}
            return Message.SavedSidebar();
        }),
});

export const Navigate = Command.define("Navigate", {
    args: { href: Schema.String },
    messages: [Message.CompletedNavigate],
    execute: ({ href }) =>
        Navigation.pushUrl(href).pipe(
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

export const ScrollTo = Command.define("ScrollTo", {
    args: { id: Schema.String },
    messages: [Message.CompletedNavigate],
    // The app draws the page after the browser has looked for the anchor, so it has to be scrolled to here.
    execute: ({ id }) =>
        Effect.suspend(() => {
            const selector = `#${CSS.escape(id)}`;
            return Dom.scrollIntoViewAfterPaint(selector, { block: "start" }).pipe(
                Effect.andThen(Dom.focus(selector, { preventScroll: true, makeFocusable: true })),
            );
        }).pipe(Effect.ignore, Effect.as(Message.CompletedNavigate())),
});

export const scrollToHash = (url: { hash: Option.Option<string> }) =>
    Option.match(url.hash, { onNone: () => [], onSome: (id) => [ScrollTo({ id })] });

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
