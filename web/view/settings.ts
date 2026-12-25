import type { Html } from "foldkit/html";
import { dateTime } from "../domain";
import { smtpMoved } from "../forms";
import { isAdmin, Message, type Model } from "../model";
import { settingsTab, type SettingsTab } from "../route";
import { apiKeysPanel } from "./api-keys";
import { YOUR_PASSWORD } from "./dialog";
import { locationsPanel } from "./locations";
import { shell, tabLabel } from "./shell";
import { passwordsOn, providersOf, ssoProblem } from "./sso";
import { teamPanel } from "./team";
import {
    button,
    emptyState,
    formFooter,
    isBusy,
    listCard,
    listRow,
    meta,
    problem,
    rowMenu,
    saved,
    section,
    selectField,
    pageHeader,
    settingsRow,
    submitButton,
    textField,
    type H,
} from "./ui";

const methods = (h: H, model: Model): Html => {
    const providers = providersOf(model);
    const accounts = model.accounts ?? [];
    if (providers.length === 0) return h.empty;
    const linkedTo = (p: (typeof providers)[number], a: (typeof accounts)[number]) =>
        p.id === a.providerId && (!p.issuer || a.accountId.startsWith(`${p.issuer} `));
    const nameOf = (providerId: string) =>
        providerId === "credential"
            ? "Password"
            : (providers.find((p) => p.id === providerId)?.name ?? providerId);
    return section(
        h,
        {
            title: "Sign-in methods",
            description: "What you can sign in with, besides passkeys.",
        },
        [
            model.accounts === null
                ? model.errors["methods:list"]
                    ? h.empty
                    : h.p([h.Class("muted"), h.Role("status")], ["Loading…"])
                : listCard(
                      h,
                      "Sign-in methods",
                      accounts.map((a) =>
                          listRow(h, a.id, {
                              title: nameOf(a.providerId),
                              meta: (
                                  a.providerId === "credential"
                                      ? passwordsOn(model)
                                      : providers.some((p) => linkedTo(p, a))
                              )
                                  ? []
                                  : [meta(h, "No longer works on this server")],
                              end:
                                  accounts.length > 1
                                      ? [
                                            rowMenu(h, `Actions for ${nameOf(a.providerId)}`, [
                                                {
                                                    label: "Remove",
                                                    danger: true,
                                                    message: Message.ClickedAskDelete({
                                                        kind: "account",
                                                        id: a.id,
                                                        name:
                                                            a.providerId === "credential"
                                                                ? YOUR_PASSWORD
                                                                : nameOf(a.providerId),
                                                    }),
                                                },
                                            ]),
                                        ]
                                      : [],
                          }),
                      ),
                      h.empty,
                  ),
            problem(h, model, "methods:list"),
            ssoProblem(h, model),
            formFooter(h, [
                h.span([h.Class("grow")], []),
                ...(model.accounts === null ? [] : providers)
                    .filter((p) => !accounts.some((a) => linkedTo(p, a)))
                    .map((p) =>
                        button(h, `Link ${p.name}`, Message.ClickedLinkProvider({ id: p.id })),
                    ),
            ]),
        ],
    );
};

const profile = (h: H, model: Model): Html => {
    const input = (
        key: string,
        fallback: string,
        label: string,
        extra: Parameters<H["input"]>[0],
    ) =>
        h.input([
            h.Value(model.fields[key] ?? fallback),
            h.AriaLabel(label),
            h.OnInput((value) => Message.UpdatedField({ key, value })),
            ...extra,
        ]);
    return h.div(
        [h.Class("panel-stack")],
        [
            h.form(
                [h.Class("form"), h.OnSubmit(Message.SubmittedProfile())],
                [
                    h.div(
                        [h.Class("settings-rows")],
                        [
                            settingsRow(
                                h,
                                "Name",
                                "Shown to your team.",
                                input("profile.name", model.user?.name ?? "", "Name", [
                                    h.Autocomplete("name"),
                                    h.Required(true),
                                ]),
                            ),
                            settingsRow(
                                h,
                                "Email",
                                "Your sign-in address cannot be changed here.",
                                input("profile.email", model.user?.email ?? "", "Email", [
                                    h.Type("email"),
                                    h.Readonly(true),
                                ]),
                            ),
                        ],
                    ),
                    problem(h, model, "form:profile"),
                    formFooter(h, [
                        saved(h, model, "form:profile"),
                        h.span([h.Class("grow")], []),
                        submitButton(h, "Save", isBusy(model, "form:profile")),
                    ]),
                ],
            ),
            methods(h, model),
        ],
    );
};

const passkeys = (h: H, model: Model): Html =>
    section(
        h,
        {
            title: "Passkeys",
            description: "Sign in with your device instead of a password.",
        },
        [
            model.passkeys === null
                ? model.errors.passkeys
                    ? h.p(
                          [h.Class("banner problem"), h.Role("alert")],
                          [`Could not load your passkeys: ${model.errors.passkeys}`],
                      )
                    : h.p([h.Class("muted"), h.Role("status")], ["Loading…"])
                : model.passkeys.length === 0
                  ? emptyState(h, "No passkeys yet.", "Add one to sign in without a password.")
                  : listCard(
                        h,
                        "Passkeys",
                        model.passkeys.map((p) =>
                            listRow(h, p.id, {
                                title: p.name || "Passkey",
                                meta: [meta(h, `Added ${dateTime(Date.parse(p.createdAt))}`)],
                                end: [
                                    rowMenu(h, `Actions for ${p.name || "passkey"}`, [
                                        {
                                            label: "Delete",
                                            danger: true,
                                            message: Message.ClickedAskDelete({
                                                kind: "passkey",
                                                id: p.id,
                                                name: p.name || "this passkey",
                                            }),
                                        },
                                    ]),
                                ],
                            }),
                        ),
                        emptyState(h, "No passkeys yet.", "Add one to sign in without a password."),
                    ),
            problem(h, model, "passkeys:list"),
            problem(h, model, "passkey"),
            formFooter(h, [
                saved(h, model, "passkey"),
                h.span([h.Class("grow")], []),
                button(h, "Add a passkey", Message.ClickedAddPasskey(), {
                    busy: isBusy(model, "passkey"),
                }),
            ]),
        ],
    );

const password = (h: H, model: Model): Html =>
    section(h, { title: "Change password" }, [
        h.form(
            [h.Class("form"), h.OnSubmit(Message.SubmittedPassword())],
            [
                h.div(
                    [h.Class("fields")],
                    [
                        textField(h, model, {
                            key: "pw.current",
                            label: "Current password",
                            type: "password",
                            autocomplete: "current-password",
                            required: true,
                        }),
                        textField(h, model, {
                            key: "pw.next",
                            label: "New password",
                            type: "password",
                            autocomplete: "new-password",
                            required: true,
                            hint: "At least 8 characters.",
                        }),
                        textField(h, model, {
                            key: "pw.confirm",
                            label: "Repeat the new password",
                            type: "password",
                            autocomplete: "new-password",
                            required: true,
                        }),
                    ],
                ),
                problem(h, model, "form:password"),
                formFooter(h, [
                    saved(h, model, "form:password"),
                    h.span([h.Class("grow")], []),
                    submitButton(h, "Change password", isBusy(model, "form:password")),
                ]),
            ],
        ),
    ]);

const sessions = (h: H, model: Model): Html =>
    section(h, { title: "Sessions" }, [
        settingsRow(
            h,
            "Other devices",
            "Sign out everywhere except this browser.",
            button(h, "Sign out of other sessions", Message.ClickedRevokeOthers(), {
                busy: isBusy(model, "form:sessions"),
            }),
        ),
        problem(h, model, "form:sessions"),
        saved(h, model, "form:sessions"),
    ]);

const security = (h: H, model: Model): Html => {
    // Someone who only ever signed in with a provider has no password to change.
    const hasPassword =
        passwordsOn(model) && (model.accounts?.some((a) => a.providerId === "credential") ?? true);
    return h.div(
        [h.Class("panel-stack")],
        [passkeys(h, model), hasPassword ? password(h, model) : h.empty, sessions(h, model)],
    );
};

const mail = (h: H, model: Model): Html => {
    const current = model.smtp;
    const result = model.tests.smtp;
    return h.div(
        [h.Class("panel-stack")],
        [
            !isAdmin(model)
                ? h.p([h.Class("muted")], ["Only an owner or admin can change the mail server."])
                : current === null
                  ? model.errors.smtp
                      ? h.p(
                            [h.Class("banner problem"), h.Role("alert")],
                            [`Could not load the mail settings: ${model.errors.smtp}`],
                        )
                      : h.p([h.Class("muted"), h.Role("status")], ["Loading…"])
                  : h.form(
                        [h.Class("form"), h.OnSubmit(Message.SubmittedSmtp())],
                        [
                            h.div(
                                [h.Class("fields")],
                                [
                                    textField(h, model, {
                                        key: "smtp.host",
                                        fallback: current.host,
                                        label: "Host",
                                        placeholder: "smtp.example.com",
                                        required: true,
                                    }),
                                    textField(h, model, {
                                        key: "smtp.port",
                                        fallback: String(current.port),
                                        label: "Port",
                                        type: "number",
                                        required: true,
                                    }),
                                    selectField(h, model, {
                                        key: "smtp.secure",
                                        label: "Encryption",
                                        choices: [
                                            ["starttls", "STARTTLS (usually port 587)"],
                                            ["tls", "TLS (usually port 465)"],
                                        ],
                                        fallback: current.secure ? "tls" : "starttls",
                                    }),
                                    textField(h, model, {
                                        key: "smtp.user",
                                        fallback: current.user,
                                        label: "Username",
                                        autocomplete: "off",
                                    }),
                                    textField(h, model, {
                                        key: "smtp.password",
                                        label: "Password",
                                        type: "password",
                                        autocomplete: "new-password",
                                        hint: !current.hasPassword
                                            ? "Leave blank if the server needs none."
                                            : smtpMoved(model.fields, current)
                                              ? "The mail server changed, so enter the password again. Clear the username if the new server needs no login."
                                              : "A password is saved. Leave this blank to keep it.",
                                    }),
                                    textField(h, model, {
                                        key: "smtp.from",
                                        fallback: current.from,
                                        label: "From",
                                        placeholder: "Wakebird <alerts@example.com>",
                                        required: true,
                                    }),
                                ],
                            ),
                            problem(h, model, "form:smtp"),
                            problem(h, model, "test:smtp"),
                            result === undefined || result === "ok"
                                ? h.empty
                                : h.p([h.Class("problem"), h.Role("alert")], [result]),
                            formFooter(h, [
                                saved(h, model, "form:smtp"),
                                result === "ok"
                                    ? h.p(
                                          [h.Class("done"), h.Role("status")],
                                          [`Test email sent to ${model.user?.email ?? "you"}.`],
                                      )
                                    : h.empty,
                                h.span([h.Class("grow")], []),
                                button(h, "Send a test email", Message.ClickedTestSmtp(), {
                                    busy: isBusy(model, "test:smtp"),
                                }),
                                submitButton(h, "Save", isBusy(model, "form:smtp")),
                            ]),
                        ],
                    ),
        ],
    );
};

const PANELS: Record<SettingsTab, (h: H, model: Model) => Html> = {
    profile,
    team: teamPanel,
    security,
    "api-keys": apiKeysPanel,
    locations: locationsPanel,
    mail,
};

const DESCRIPTIONS: Record<SettingsTab, (model: Model) => string> = {
    profile: () => "How you appear to the rest of your team.",
    team: (m) =>
        `${m.workspace?.org.name ?? "Your team"}. Everyone here sees the same monitors, channels and status pages.`,
    security: () => "Passkeys, your password and where you are signed in.",
    "api-keys": () => "Keys for scripts and agents to read, or read and change, your monitors.",
    locations: () =>
        "Check your sites from other places too, to know whether one is down for everyone or only from one network.",
    mail: () =>
        "The SMTP server this install sends password resets, invitations and alerts through.",
};

export const settingsPage = (h: H, model: Model): Html => {
    const tab = settingsTab(model.route);
    return shell(
        h,
        model,
        [pageHeader(h, tabLabel(tab), DESCRIPTIONS[tab](model)), PANELS[tab](h, model)],
        [],
        "narrow",
    );
};
