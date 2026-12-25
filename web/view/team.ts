import type { Html } from "foldkit/html";
import { Message, SESSION, type Model } from "../model";
import { dialog } from "./dialog";
import { brand } from "./site";
import {
    button,
    choice,
    isBusy,
    link,
    listCard,
    listRow,
    meta,
    pill,
    problem,
    rowMenu,
    section,
    selectField,
    settingsRow,
    submitButton,
    textField,
    type H,
} from "./ui";
import { or, passwordsOn, providerButtons, providersOf, ssoProblem } from "./sso";

const canManage = (model: Model) =>
    model.workspace?.role === "owner" || model.workspace?.role === "admin";

const ROLES = [
    ["member", "Member"],
    ["admin", "Admin"],
] as const;

const roleSelect = (h: H, memberId: string, role: string, name: string): Html =>
    choice(h, {
        label: `Role of ${name}`,
        value: role,
        choices: ROLES,
        onChange: (value) => Message.ChangedMemberRole({ memberId, role: value }),
    });

const inviteDialog = (h: H, model: Model): Html =>
    dialog(h, {
        open: model.creating === "invite",
        title: "Invite someone",
        description:
            model.instance?.edition === "self-hosted" && providersOf(model).length > 0
                ? "They sign in or create an account with this address, then accept. A new person who continues with a provider joins at once."
                : "They sign in or create an account with this address, then accept.",
        onClose: Message.ClickedCloseCreate(),
        onSubmit: Message.SubmittedInvite(),
        body:
            model.creating !== "invite"
                ? []
                : [
                      h.div(
                          [h.Class("fields")],
                          [
                              textField(h, model, {
                                  key: "team.email",
                                  label: "Email",
                                  type: "email",
                                  placeholder: "colleague@example.com",
                                  required: true,
                              }),
                              selectField(h, model, {
                                  key: "team.role",
                                  label: "Role",
                                  choices: ROLES,
                                  fallback: "member",
                              }),
                          ],
                      ),
                      problem(h, model, "form:team"),
                  ],
        footer: [
            button(h, "Cancel", Message.ClickedCloseCreate()),
            submitButton(h, "Send invitation", isBusy(model, "form:team")),
        ],
    });

export const teamPanel = (h: H, model: Model): Html => {
    const manage = canManage(model);
    const members = model.team?.members ?? [];
    const invitations = model.team?.invitations ?? [];
    return h.div(
        [h.Class("panel-stack")],
        [
            (model.workspace?.orgs.length ?? 0) < 2
                ? h.empty
                : settingsRow(
                      h,
                      "Current team",
                      "You belong to more than one team. Switch to see another's monitors.",
                      choice(h, {
                          label: "Team",
                          value: model.workspace?.org.id ?? "",
                          choices: (model.workspace?.orgs ?? []).map(
                              (o) => [o.id, o.name] as const,
                          ),
                          onChange: (id) => Message.ChangedOrg({ id }),
                          disabled: isBusy(model, "org:switch"),
                      }),
                  ),
            model.team === null
                ? model.errors.team
                    ? h.p(
                          [h.Class("banner problem"), h.Role("alert")],
                          [`Could not load the team: ${model.errors.team}`],
                      )
                    : h.p([h.Class("muted"), h.Role("status")], ["Loading…"])
                : section(
                      h,
                      {
                          title: "Members",
                          actions: manage
                              ? [button(h, "Invite", Message.ClickedOpenCreate({ kind: "invite" }))]
                              : [],
                      },
                      [
                          listCard(
                              h,
                              "Members",
                              members.map((m) =>
                                  listRow(h, m.id, {
                                      title: m.name || m.email,
                                      meta: [meta(h, m.email)],
                                      end:
                                          manage &&
                                          m.role !== "owner" &&
                                          m.userId !== model.workspace?.userId
                                              ? [
                                                    roleSelect(h, m.id, m.role, m.name || m.email),
                                                    rowMenu(h, `Actions for ${m.name || m.email}`, [
                                                        {
                                                            label: "Remove from team",
                                                            danger: true,
                                                            message: Message.ClickedAskDelete({
                                                                kind: "member",
                                                                id: m.id,
                                                                name: m.name || m.email,
                                                            }),
                                                        },
                                                    ]),
                                                ]
                                              : [pill(h, "neutral", m.role)],
                                  }),
                              ),
                              h.empty,
                          ),
                          problem(h, model, "team:list"),
                      ],
                  ),
            invitations.length === 0
                ? h.empty
                : section(h, { title: "Pending invitations" }, [
                      listCard(
                          h,
                          "Pending invitations",
                          invitations.map((i) =>
                              listRow(h, i.id, {
                                  title: i.email,
                                  end: [
                                      pill(h, "neutral", i.role),
                                      ...(manage
                                          ? [
                                                rowMenu(h, `Actions for ${i.email}`, [
                                                    {
                                                        label: "Cancel invitation",
                                                        danger: true,
                                                        message: Message.ClickedAskDelete({
                                                            kind: "invitation",
                                                            id: i.id,
                                                            name: i.email,
                                                        }),
                                                    },
                                                ]),
                                            ]
                                          : []),
                                  ],
                              }),
                          ),
                          h.empty,
                      ),
                  ]),
            manage
                ? inviteDialog(h, model)
                : h.p(
                      [h.Class("muted small")],
                      ["Only owners and admins can invite people or change roles."],
                  ),
        ],
    );
};

export const invite = (h: H, model: Model, id: string): Html => {
    const signedOut = model.session !== SESSION.SignedIn;
    const info = model.invite;
    return h.div(
        [h.Class("site dark")],
        [
            h.main(
                [h.Id("main"), h.Class("auth-split")],
                [
                    h.section(
                        [h.Class("auth-side")],
                        [
                            brand(h),
                            h.div(
                                [h.Class("auth-form")],
                                [
                                    h.h1([], ["You are invited"]),
                                    signedOut
                                        ? h.div(
                                              [h.Class("form")],
                                              [
                                                  h.p(
                                                      [h.Class("muted")],
                                                      [
                                                          passwordsOn(model)
                                                              ? "Sign in, or create an account with the email address that was invited, then come back to this invitation. It is kept for you."
                                                              : "Sign in with the email address that was invited.",
                                                      ],
                                                  ),
                                                  providerButtons(h, model),
                                                  ssoProblem(h, model),
                                                  providersOf(model).length > 0 ? or(h) : h.empty,
                                                  link(h, "/signin", "Sign in", "btn primary"),
                                                  passwordsOn(model)
                                                      ? link(
                                                            h,
                                                            "/signup",
                                                            "Create an account",
                                                            "btn secondary",
                                                        )
                                                      : h.empty,
                                              ],
                                          )
                                        : info && info.id === id
                                          ? h.div(
                                                [h.Class("form")],
                                                [
                                                    h.p(
                                                        [h.Class("muted")],
                                                        [`Join ${info.orgName} as ${info.role}.`],
                                                    ),
                                                    problem(h, model, "invite:answer"),
                                                    h.div(
                                                        [h.Class("auth-actions")],
                                                        [
                                                            button(
                                                                h,
                                                                "Decline",
                                                                Message.ClickedDeclineInvite({
                                                                    id,
                                                                }),
                                                                {
                                                                    disabled: isBusy(
                                                                        model,
                                                                        "invite:answer",
                                                                    ),
                                                                },
                                                            ),
                                                            button(
                                                                h,
                                                                "Accept",
                                                                Message.ClickedAcceptInvite({ id }),
                                                                {
                                                                    variant: "primary",
                                                                    busy: isBusy(
                                                                        model,
                                                                        "invite:answer",
                                                                    ),
                                                                },
                                                            ),
                                                        ],
                                                    ),
                                                ],
                                            )
                                          : model.errors.invite
                                            ? h.div(
                                                  [h.Class("form")],
                                                  [
                                                      h.p(
                                                          [h.Class("problem"), h.Role("alert")],
                                                          [model.errors.invite],
                                                      ),
                                                      h.p(
                                                          [h.Class("muted small")],
                                                          [
                                                              `You are signed in as ${model.user?.email ?? ""}. The invitation is only for the address it was sent to.`,
                                                          ],
                                                      ),
                                                      link(
                                                          h,
                                                          "/",
                                                          "Go to your monitors",
                                                          "btn secondary",
                                                      ),
                                                  ],
                                              )
                                            : h.p(
                                                  [h.Class("muted"), h.Role("status")],
                                                  ["Loading…"],
                                              ),
                                ],
                            ),
                        ],
                    ),
                ],
            ),
        ],
    );
};
