import type { Html } from "foldkit/html";
import {
    CHANNEL_KINDS,
    CHANNEL_SPECS,
    SIGNING_FIELD,
    inWords,
    type ChannelKind,
    type FieldSpec,
} from "../shared/channel-kinds";
import { isActive, type Window as Schedule } from "../shared/maintenance";
import { SEVERITY_LABEL, WEEKDAY_CHOICES, browserZone, dateTime, describeWindow } from "../domain";
import { channelMoved, removeKey, removes } from "../forms";
import type { Channel, StatusPage } from "../schemas";
import { lookRows, previewPane, segmented, themePicker } from "./page-look";
import { Message, type Model } from "../model";
import { KINDS_BY_USE, KIND_NAME, brandIcon } from "./brand-icons";
import { icon } from "./icons";
import { sdk } from "./sdk";
import { shell } from "./shell";
import { dialog } from "./dialog";
import {
    button,
    checks,
    emptyState,
    isBusy,
    link,
    listCard,
    listRow,
    meta,
    pageHeader,
    pill,
    problem,
    rowInput,
    rowMenu,
    rowSelect,
    saved,
    section,
    selectField,
    settingsRow,
    submitButton,
    textArea,
    textField,
    type H,
} from "./ui";

const heading = (
    h: H,
    title: string,
    intro: string,
    create: { label: string; kind: string },
): Html => pageHeader(h, title, intro, [createButton(h, create)]);

const createButton = (h: H, c: { label: string; kind: string }): Html =>
    button(h, c.label, Message.ClickedOpenCreate({ kind: c.kind }), { variant: "primary" });

const loading = (h: H, model: Model): Html | null =>
    model.adminLoaded
        ? null
        : model.errors.admin
          ? h.p(
                [h.Class("banner problem"), h.Role("alert")],
                [`Could not load this page: ${model.errors.admin}`],
            )
          : h.p([h.Class("muted"), h.Role("status")], ["Loading…"]);

const monitorChoices = (model: Model) =>
    model.monitors.map((m) => ({ value: m.id, label: m.name }));

const KINDS = CHANNEL_KINDS.map((k) => [k, CHANNEL_SPECS[k].label] as const);

const removeBox = (h: H, model: Model, name: string, words: string): Html => {
    const checked = removes(model.fields, name);
    return h.label(
        [h.Class("check")],
        [
            h.input([
                h.Type("checkbox"),
                h.Checked(checked),
                h.Disabled(Boolean(model.fields[`channelset.${name}`]?.trim())),
                h.OnChange(() =>
                    Message.UpdatedField({ key: removeKey(name), value: checked ? "" : "yes" }),
                ),
            ]),
            h.span([], [`Remove the saved ${words}`]),
        ],
    );
};

/** Whether the other one of two ways to send is typed, which drops this saved one. */
const replaced = (model: Model, c: Channel, f: FieldSpec) =>
    Boolean(f.oneOf) &&
    CHANNEL_SPECS[c.kind as ChannelKind].fields.some(
        (o) => o.oneOf && o !== f && model.fields[`channelset.${o.name}`]?.trim(),
    );

const leftBehind = (model: Model, c: Channel): readonly FieldSpec[] =>
    channelMoved(model.fields, c)
        ? CHANNEL_SPECS[c.kind as ChannelKind].fields.filter(
              (f) =>
                  f.secret &&
                  f.input !== "url" &&
                  c.config[f.name] &&
                  !model.fields[`channelset.${f.name}`]?.trim() &&
                  !removes(model.fields, f.name) &&
                  !replaced(model, c, f),
          )
        : [];

/** What the edit form says under a setting. The server decides: this only says it before the save. */
const editHint = (model: Model, c: Channel, f: FieldSpec): string | undefined => {
    const again = leftBehind(model, c);
    const what = f.input === "url" && f.secret ? "address" : "server";
    if (f.input === "url" && again.length > 0)
        return `Another ${what}: type the ${again.map(inWords).join(" and the ")} again. What is saved is not sent there.`;
    if (!f.secret)
        return f.input === "url"
            ? "Without a login (user:password@), which is never sent. If one was saved here, saving removes it."
            : f.hint;
    const saved = c.config[f.name];
    if (!saved) return f.hint;
    if (model.fields[`channelset.${f.name}`]?.trim()) return "Replaces the saved one.";
    if (removes(model.fields, f.name) || replaced(model, c, f)) return "Removed when you save.";
    if (again.includes(f))
        return `The ${c.kind === "webhook" ? "address" : "server address"} changed, so enter this again${f.required || f.oneOf ? "" : " or remove it"}.`;
    return `Saved${saved === "…" ? "" : ` (${saved})`}. Leave this empty to keep it.${f.input === "textarea" ? " What you type replaces all of it." : ""}`;
};

const signingRow = (h: H, model: Model, c: Channel): Html =>
    h.div(
        [h.Class("field wide")],
        [
            h.span([h.Class("label")], ["Signing secret"]),
            h.small(
                [h.Class("hint")],
                [
                    removes(model.fields, SIGNING_FIELD)
                        ? "Removed when you save."
                        : channelMoved(model.fields, c)
                          ? "Another address: the signing secret cannot move there. Remove it, and make a new one after saving."
                          : `Saved (${c.config[SIGNING_FIELD]}). It signs each request.`,
                ],
            ),
            removeBox(h, model, SIGNING_FIELD, "signing secret"),
        ],
    );

const settingField = (h: H, model: Model, f: FieldSpec, saved?: Channel): Html => {
    const key = `${saved ? "channelset" : "channel"}.${f.name}`;
    const hint = saved ? editHint(model, saved, f) : f.hint;
    const kept = f.secret === true && Boolean(saved?.config[f.name]);
    const control = settingControl(h, model, key, {
        ...f,
        hint,
        placeholder: kept ? "Saved" : f.placeholder,
        required: f.required && !(saved && kept && !leftBehind(model, saved).includes(f)),
    });
    return kept && !f.required && !f.oneOf
        ? h.div([h.Class("field wide")], [control, removeBox(h, model, f.name, inWords(f))])
        : control;
};

const settingControl = (h: H, model: Model, key: string, f: FieldSpec): Html => {
    if (f.input === "select")
        return selectField(h, model, {
            key,
            label: f.label,
            choices: f.choices ?? [],
            fallback: f.fallback ?? f.choices?.[0]?.[0] ?? "",
        });
    if (f.input === "textarea")
        return textArea(h, model, key, f.label, f.placeholder ?? "", { hint: f.hint });
    return textField(h, model, {
        key,
        label: f.label,
        type: f.input,
        placeholder: f.placeholder ?? f.fallback,
        required: f.required === true && f.fallback === undefined,
        wide: f.input === "url" || f.secret === true,
        mono: f.secret === true || f.input === "url",
        hint: f.hint,
    });
};

const configLine = (config: Readonly<Record<string, string>>): string =>
    Object.entries(config)
        .filter(([name, value]) => value !== "" && name !== "bodyTemplate")
        .map(([name, value]) => `${name}: ${value}`)
        .join(" · ");

const secretCard = (h: H, model: Model): Html =>
    model.newKey === null
        ? h.empty
        : h.section(
              [h.Class("card"), h.Role("status")],
              [
                  h.h3([], [model.newKey.name]),
                  h.p(
                      [h.Class("muted")],
                      [
                          "Copy it now. It is shown once. Each request carries webhook-id, webhook-timestamp and webhook-signature headers (standard-webhooks) made with it.",
                      ],
                  ),
                  h.pre([h.Class("snippet-body")], [h.code([], [model.newKey.secret])]),
                  button(h, "Done", Message.DismissedNewKey()),
              ],
          );

const channelForm = (h: H, model: Model, kind: ChannelKind, saved?: Channel): Html => {
    const key = (name: string) => `${saved ? "channelset" : "channel"}.${name}`;
    return h.div(
        [h.Class("fields")],
        [
            textField(h, model, {
                key: key("name"),
                label: "Name",
                placeholder: "On-call Slack",
                required: true,
            }),
            saved
                ? textField(h, model, {
                      key: key("kind"),
                      label: "Type",
                      fallback: CHANNEL_SPECS[kind].label,
                      readonly: true,
                  })
                : selectField(h, model, {
                      key: key("kind"),
                      label: "Type",
                      choices: KINDS,
                      fallback: "slack",
                  }),
            ...CHANNEL_SPECS[kind].fields.map((f) => settingField(h, model, f, saved)),
            ...(saved?.config[SIGNING_FIELD] ? [signingRow(h, model, saved)] : []),
            selectField(h, model, {
                key: key("recovery"),
                label: "Tell it when the monitor is back up",
                choices: [
                    ["yes", "Yes"],
                    ["no", "No"],
                ],
                fallback: "yes",
            }),
        ],
    );
};

const addDialog = (h: H, model: Model, kind: ChannelKind): Html =>
    dialog(h, {
        open: model.creating === "channel",
        title: "Add a channel",
        description:
            "Pick a type; the fields follow it. Secrets are never shown again after you save.",
        onClose: Message.ClickedCloseCreate(),
        onSubmit: Message.SubmittedChannel(),
        body:
            model.creating !== "channel"
                ? []
                : [channelForm(h, model, kind), problem(h, model, "form:channel")],
        footer: [
            button(h, "Cancel", Message.ClickedCloseCreate()),
            submitButton(h, "Add channel", isBusy(model, "form:channel")),
        ],
    });

const editDialog = (h: H, model: Model): Html => {
    const c = model.channels.find((x) => x.id === model.editing);
    const scope = `channelset:${c?.id}`;
    const busy = isBusy(model, scope);
    return dialog(h, {
        open: c !== undefined,
        title: "Edit channel",
        description: "Saved secrets are not shown. Leave one empty to keep it.",
        onClose: Message.ClickedCancelEdit(),
        onSubmit: c && Message.SubmittedChannelSettings({ id: c.id, test: false }),
        body: c ? [channelForm(h, model, c.kind as ChannelKind, c), problem(h, model, scope)] : [],
        footer: c
            ? [
                  button(h, "Cancel", Message.ClickedCancelEdit()),
                  button(
                      h,
                      "Save and test",
                      Message.SubmittedChannelSettings({ id: c.id, test: true }),
                      { disabled: busy },
                  ),
                  submitButton(h, "Save", busy),
              ]
            : [],
    });
};

const addChannelMenu = (h: H): Html => {
    const k = sdk(h);
    return k.menu(
        [
            k.menu.OnAction((d) =>
                CHANNEL_KINDS.some((x) => x === d.value)
                    ? Message.ClickedAddChannel({ kind: d.value })
                    : Message.CompletedNavigate(),
            ),
        ],
        [
            k.trigger(
                [],
                [
                    h.button(
                        [h.Type("button"), h.Class("btn primary")],
                        [h.span([], ["Add channel"]), icon(h, "chevrons")],
                    ),
                ],
            ),
            k.menuContent(
                [h.Class("menu"), h.Attribute("side", "bottom"), h.Attribute("align", "end")],
                KINDS_BY_USE.map((kind) =>
                    k.item(
                        [h.Attribute("value", kind)],
                        [brandIcon(h, kind), h.span([], [KIND_NAME[kind]])],
                    ),
                ),
            ),
        ],
    );
};

const notDelivered = (h: H, f: NonNullable<Channel["lastFailure"]>): Html =>
    h.p(
        [h.Class("list-meta problem-text")],
        [
            `Alert for ${(f.monitor ?? f.location)?.name} not delivered on ${dateTime(f.at)}: ${f.reason}. Fix it, then choose Send test.`,
        ],
    );

export const notifications = (h: H, model: Model): Html => {
    const kind = (model.fields["channel.kind"] || "slack") as ChannelKind;
    return shell(
        h,
        model,
        [
            pageHeader(
                h,
                "Notifications",
                "Where to send an alert when a monitor goes down, and again when it is back.",
                [addChannelMenu(h)],
            ),
            secretCard(h, model),
            loading(h, model) ??
                listCard(
                    h,
                    "Notification channels",
                    model.channels.map((c) => {
                        const result = model.tests[c.id];
                        return listRow(h, c.id, {
                            id: `channel-${c.id}`,
                            title: c.name,
                            start: CHANNEL_KINDS.some((x) => x === c.kind)
                                ? brandIcon(h, c.kind as ChannelKind)
                                : undefined,
                            meta: [
                                meta(h, configLine(c.config), true),
                                ...(c.sendOnRecovery
                                    ? []
                                    : [meta(h, "No notice when the monitor recovers")]),
                                ...(c.lastFailure ? [notDelivered(h, c.lastFailure)] : []),
                                h.p(
                                    [
                                        h.Class(
                                            `list-meta ${result === "ok" ? "ok-text" : "problem-text"}`,
                                        ),
                                        h.AriaLive("polite"),
                                    ],
                                    [
                                        result === undefined
                                            ? ""
                                            : result === "ok"
                                              ? "Test sent. Check the channel."
                                              : `Test failed: ${result}`,
                                    ],
                                ),
                                problem(h, model, `test:${c.id}`),
                                problem(h, model, `sign:${c.id}`),
                            ],
                            end: [
                                rowMenu(h, `Actions for ${c.name}`, [
                                    ...(CHANNEL_KINDS.some((x) => x === c.kind)
                                        ? [
                                              {
                                                  label: "Edit",
                                                  message: Message.ClickedEditChannel({ id: c.id }),
                                              },
                                          ]
                                        : []),
                                    {
                                        label: "Send test",
                                        message: Message.ClickedTestChannel({ id: c.id }),
                                    },
                                    ...(c.kind === "webhook"
                                        ? [
                                              {
                                                  label: "New signing secret",
                                                  message: Message.ClickedSignChannel({
                                                      id: c.id,
                                                      name: c.name,
                                                  }),
                                              },
                                          ]
                                        : []),
                                    {
                                        label: "Delete",
                                        danger: true,
                                        message: Message.ClickedAskDelete({
                                            kind: "channel",
                                            id: c.id,
                                            name: c.name,
                                        }),
                                    },
                                ]),
                            ],
                        });
                    }),
                    emptyState(h, "No channels yet", "Add one below, then attach it to a monitor."),
                ),
            problem(h, model, "form:list"),
            addDialog(h, model, kind),
            editDialog(h, model),
        ].filter((x): x is Html => x !== null),
    );
};

const dnsRecords = (h: H, rows: readonly (readonly [string, string, string])[]): Html =>
    h.table(
        [h.Class("dns")],
        [
            h.thead(
                [],
                [
                    h.tr(
                        [],
                        ["Type", "Name", "Value"].map((c) => h.th([], [c])),
                    ),
                ],
            ),
            h.tbody(
                [],
                rows.map(([type, name, value]) =>
                    h.tr(
                        [],
                        [
                            h.td([], [type]),
                            h.td([], [h.code([], [name])]),
                            h.td([], [h.code([], [value])]),
                        ],
                    ),
                ),
            ),
        ],
    );

const YES_NO = [
    ["no", "No"],
    ["yes", "Yes"],
] as const;

const EMAIL_UPDATES = [
    ["off", "No"],
    ["posts", "Yes, updates you post"],
    ["all", "Yes, updates and outages"],
] as const;

const emailRow = (h: H, model: Model, page: StatusPage): Html => {
    const missing = model.workspace?.mail === false;
    const selfHosted = model.instance?.edition === "self-hosted";
    const help = missing
        ? `This server cannot send mail yet. ${selfHosted ? "An owner or admin can set up a mail server under Settings, Mail." : "Set SMTP_URL and MAIL_FROM on the server."}`
        : "They confirm by email first. Every mail has an unsubscribe link.";
    return settingsRow(
        h,
        "Let visitors subscribe by email",
        help,
        // A page that already has it on can always turn it off.
        missing && page.emailUpdates === "off"
            ? h.span([h.Class("muted")], ["Off"])
            : rowSelect(
                  h,
                  model,
                  `pageset.${page.id}.email`,
                  page.emailUpdates,
                  "Let visitors subscribe by email",
                  EMAIL_UPDATES,
              ),
    );
};

const SHOWN_SUBSCRIBERS = 100;

const subscribersSection = (h: H, model: Model, page: StatusPage): Html => {
    const list = model.subscribers?.pageId === page.id ? model.subscribers.list : null;
    if (list === null) return problem(h, model, "subscribers");
    if (page.emailUpdates === "off" && list.confirmed + list.pending === 0) return h.empty;
    const items = list.items ?? [];
    const counts = `${list.confirmed} confirmed, ${list.pending} waiting to confirm.`;
    return section(
        h,
        {
            title: "Subscribers",
            description:
                items.length > SHOWN_SUBSCRIBERS
                    ? `${counts} The first ${SHOWN_SUBSCRIBERS} are listed. The export has every confirmed one.`
                    : counts,
            level: 2,
            actions:
                list.items && list.confirmed > 0
                    ? [
                          button(
                              h,
                              "Export CSV",
                              Message.ClickedExportSubscribers({ pageId: page.id }),
                          ),
                      ]
                    : [],
        },
        list.items === null
            ? [h.p([h.Class("muted")], ["Only owners and admins can see the addresses."])]
            : [
                  listCard(
                      h,
                      "Subscribers",
                      items.slice(0, SHOWN_SUBSCRIBERS).map((s) =>
                          listRow(h, s.id, {
                              title: s.email,
                              meta: [
                                  meta(
                                      h,
                                      s.confirmedAt === null
                                          ? "Waiting to confirm"
                                          : `Since ${dateTime(s.confirmedAt)}`,
                                  ),
                              ],
                              end: [
                                  rowMenu(h, `Actions for ${s.email}`, [
                                      {
                                          label: "Remove",
                                          danger: true,
                                          message: Message.ClickedAskDelete({
                                              kind: "subscriber",
                                              id: s.id,
                                              name: s.email,
                                          }),
                                      },
                                  ]),
                              ],
                          }),
                      ),
                      emptyState(h, "No subscribers", "Visitors sign up on the public page."),
                  ),
              ],
    );
};

const pageForm = (h: H, model: Model, page: StatusPage): Html => {
    const key = (name: string) => `pageset.${page.id}.${name}`;
    return h.form(
        [
            h.Id(`page-form-${page.id}`),
            h.Class("form-sections"),
            h.OnSubmit(Message.SubmittedPageSettings({ pageId: page.id })),
        ],
        [
            problem(h, model, "form:pageset"),
            saved(h, model, "form:pageset"),
            section(h, { title: "General", level: 2 }, [
                h.div(
                    [h.Class("fields")],
                    [
                        textField(h, model, {
                            key: key("title"),
                            fallback: page.title,
                            label: "Title",
                            required: true,
                        }),
                        textField(h, model, {
                            key: key("slug"),
                            fallback: page.slug,
                            label: "Address",
                            required: true,
                            mono: true,
                            hint: "Public at /status/<address>. It must be unique.",
                        }),
                        textField(h, model, {
                            key: key("description"),
                            fallback: page.description,
                            label: "Description",
                            wide: true,
                        }),
                    ],
                ),
            ]),
            section(h, { title: "Appearance", level: 2 }, [
                themePicker(h, model, page),
                h.div(
                    [h.Class("settings-rows")],
                    [
                        ...lookRows(h, model, page),
                        settingsRow(
                            h,
                            "Logo",
                            "An https address. Shown in the header.",
                            rowInput(h, model, key("logo"), page.logoUrl, "Logo address", [
                                h.Placeholder("https://example.com/logo.png"),
                            ]),
                        ),
                        settingsRow(
                            h,
                            "Footer",
                            "Plain text, up to 500 characters.",
                            rowInput(h, model, key("footer"), page.footer, "Footer text"),
                        ),
                        settingsRow(
                            h,
                            "Certificate expiry",
                            "Show how many days are left on each certificate monitor.",
                            rowSelect(
                                h,
                                model,
                                key("cert"),
                                page.showCertExpiry ? "yes" : "no",
                                "Show certificate expiry",
                                YES_NO,
                            ),
                        ),
                        settingsRow(
                            h,
                            "Search engines",
                            "Ask them not to list this page.",
                            rowSelect(
                                h,
                                model,
                                key("noindex"),
                                page.noindex ? "yes" : "no",
                                "Hide from search engines",
                                YES_NO,
                            ),
                        ),
                    ],
                ),
                textArea(h, model, key("css"), "Custom CSS", "", {
                    rows: 6,
                    mono: true,
                    fallback: page.customCss,
                    hint: "Up to 10 KB. @import, remote url(...) and backslash escapes are removed when you save, so it cannot load other sites.",
                }),
            ]),
            section(h, { title: "Email updates", level: 2 }, [
                h.div([h.Class("settings-rows")], [emailRow(h, model, page)]),
            ]),
        ],
    );
};

const groupsSection = (h: H, model: Model, page: StatusPage): Html => {
    const names = new Map(model.monitors.map((m) => [m.id, m.name]));
    return section(
        h,
        {
            title: "Monitors",
            description: "What visitors see, in groups.",
            level: 2,
            actions: [button(h, "Add group", Message.ClickedOpenCreate({ kind: "group" }))],
        },
        [
            listCard(
                h,
                "Groups",
                page.groups.map((g, index) =>
                    listRow(h, `${page.id}:${index}`, {
                        title: g.name,
                        meta: [
                            meta(
                                h,
                                g.monitorIds
                                    .map((id) => names.get(id) ?? "a deleted monitor")
                                    .join(", "),
                            ),
                        ],
                        end: [
                            rowMenu(h, `Actions for ${g.name}`, [
                                {
                                    label: "Remove",
                                    danger: true,
                                    message: Message.ClickedAskDelete({
                                        kind: "group",
                                        id: `${page.id}:${index}`,
                                        name: g.name,
                                    }),
                                },
                            ]),
                        ],
                    }),
                ),
                emptyState(h, "Nothing is shown yet", "Add a group of monitors."),
            ),
            problem(h, model, "form:group"),
        ],
    );
};

const accessSection = (h: H, model: Model, page: StatusPage): Html =>
    section(h, { title: "Access", level: 2 }, [
        h.div(
            [h.Class("settings-rows")],
            [
                settingsRow(
                    h,
                    "Password",
                    page.locked
                        ? "This page asks for a password. It has no feed while it does."
                        : "Anyone with the address can see this page. Set a password to ask for one first.",
                    h.form(
                        [
                            h.Class("inline-form"),
                            h.OnSubmit(
                                Message.SubmittedPagePassword({ pageId: page.id, clear: false }),
                            ),
                        ],
                        [
                            rowInput(
                                h,
                                model,
                                `pagepw.${page.id}`,
                                "",
                                page.locked ? "New password" : "Password",
                                [
                                    h.Type("password"),
                                    h.Autocomplete("new-password"),
                                    h.Placeholder(
                                        page.locked ? "New password" : "6 characters or more",
                                    ),
                                ],
                            ),
                            submitButton(
                                h,
                                page.locked ? "Change" : "Set",
                                isBusy(model, "form:pagepw"),
                                "secondary",
                            ),
                            ...(page.locked
                                ? [
                                      button(
                                          h,
                                          "Remove",
                                          Message.SubmittedPagePassword({
                                              pageId: page.id,
                                              clear: true,
                                          }),
                                      ),
                                  ]
                                : []),
                        ],
                    ),
                ),
            ],
        ),
        problem(h, model, "form:pagepw"),
    ]);

const domainSection = (h: H, model: Model, page: StatusPage): Html => {
    const target = model.instance ? new URL(model.instance.appUrl).hostname : "";
    const result = model.tests[`domain:${page.id}`];
    return section(h, { title: "Custom domain", level: 2 }, [
        h.div(
            [h.Class("settings-rows")],
            [
                settingsRow(
                    h,
                    "Domain",
                    "Serve this page on a host name of your own, such as status.example.com. Leave empty and save to remove it.",
                    h.form(
                        [
                            h.Class("inline-form"),
                            h.OnSubmit(Message.SubmittedDomain({ pageId: page.id })),
                        ],
                        [
                            rowInput(h, model, `domain.${page.id}`, page.domain ?? "", "Domain", [
                                h.Placeholder("status.example.com"),
                            ]),
                            submitButton(h, "Save", isBusy(model, "form:domain"), "secondary"),
                        ],
                    ),
                ),
            ],
        ),
        problem(h, model, "form:domain"),
        page.domain === null
            ? h.empty
            : page.domainVerifiedAt !== null
              ? h.p(
                    [h.Class("done"), h.Role("status")],
                    [
                        "Verified. The page is live at ",
                        h.a(
                            [
                                h.Href(`https://${page.domain}`),
                                h.Target("_blank"),
                                h.Rel("noopener noreferrer"),
                            ],
                            [`https://${page.domain}`],
                        ),
                        ".",
                    ],
                )
              : h.div(
                    [h.Class("domain-setup")],
                    [
                        h.p(
                            [],
                            [
                                "Add these records at your DNS provider, then verify. The certificate is issued on the first visit.",
                            ],
                        ),
                        dnsRecords(h, [
                            ["CNAME", page.domain, target],
                            [
                                "TXT",
                                `_${page.domainToken?.startsWith("uptime-kit-") ? "uptime-kit" : "wakebird"}.${page.domain}`,
                                page.domainToken ?? "",
                            ],
                        ]),
                        button(h, "Verify", Message.ClickedVerifyDomain({ pageId: page.id }), {
                            busy: isBusy(model, `domain:${page.id}`),
                        }),
                        problem(h, model, `domain:${page.id}`),
                        result === undefined || result === "ok"
                            ? h.empty
                            : h.p([h.Class("problem"), h.Role("alert")], [result]),
                    ],
                ),
    ]);
};

const updatesSection = (h: H, model: Model, page: StatusPage): Html => {
    const posts = model.posts.filter((p) => p.pageId === page.id);
    return section(
        h,
        {
            title: "Updates",
            description: "Tell visitors about an incident.",
            level: 2,
            actions: [button(h, "Post update", Message.ClickedOpenCreate({ kind: "post" }))],
        },
        [
            listCard(
                h,
                "Updates",
                posts.map((p) =>
                    listRow(h, p.id, {
                        title: p.title,
                        meta: [
                            meta(
                                h,
                                `${p.resolved ? "Resolved" : (SEVERITY_LABEL[p.severity] ?? p.severity)} · ${dateTime(p.createdAt)}`,
                            ),
                            ...(p.body ? [meta(h, p.body)] : []),
                        ],
                        end: [
                            rowMenu(h, `Actions for ${p.title}`, [
                                {
                                    label: p.resolved ? "Reopen" : "Mark resolved",
                                    message: Message.ClickedResolvePost({
                                        id: p.id,
                                        resolved: !p.resolved,
                                    }),
                                },
                                {
                                    label: "Delete",
                                    danger: true,
                                    message: Message.ClickedAskDelete({
                                        kind: "post",
                                        id: p.id,
                                        name: p.title,
                                    }),
                                },
                            ]),
                        ],
                    }),
                ),
                emptyState(h, "No updates", "Post one to tell visitors about an incident."),
            ),
        ],
    );
};

const groupDialog = (h: H, model: Model, page: StatusPage): Html =>
    dialog(h, {
        open: model.creating === "group",
        title: "Add a group",
        description: "A named set of monitors on the page.",
        onClose: Message.ClickedCloseCreate(),
        onSubmit: Message.SubmittedGroup({ pageId: page.id }),
        body:
            model.creating !== "group"
                ? []
                : [
                      textField(h, model, {
                          key: `group.${page.id}.name`,
                          label: "Name",
                          placeholder: "Customer facing",
                          required: true,
                      }),
                      checks(
                          h,
                          model,
                          `group.${page.id}.monitors`,
                          "Monitors in it",
                          monitorChoices(model),
                          "Add a monitor first.",
                      ),
                      problem(h, model, "form:group"),
                  ],
        footer: [
            button(h, "Cancel", Message.ClickedCloseCreate()),
            submitButton(h, "Add group", isBusy(model, "form:group")),
        ],
    });

const postDialog = (h: H, model: Model, page: StatusPage): Html =>
    dialog(h, {
        open: model.creating === "post",
        title: "Post an update",
        description: "Shown on the public page until you resolve it.",
        onClose: Message.ClickedCloseCreate(),
        onSubmit: Message.SubmittedPost({ pageId: page.id }),
        body:
            model.creating !== "post"
                ? []
                : [
                      h.div(
                          [h.Class("fields")],
                          [
                              textField(h, model, {
                                  key: `post.${page.id}.title`,
                                  label: "Title",
                                  placeholder: "Investigating elevated errors",
                                  required: true,
                                  wide: true,
                              }),
                              selectField(h, model, {
                                  key: `post.${page.id}.severity`,
                                  label: "Severity",
                                  choices: [
                                      ["info", "Notice"],
                                      ["minor", "Minor issue"],
                                      ["major", "Major issue"],
                                      ["critical", "Critical"],
                                  ],
                                  fallback: "info",
                              }),
                              textArea(h, model, `post.${page.id}.body`, "Details"),
                          ],
                      ),
                      problem(h, model, "form:post"),
                  ],
        footer: [
            button(h, "Cancel", Message.ClickedCloseCreate()),
            submitButton(h, "Post update", isBusy(model, "form:post")),
        ],
    });

export const statusPageEditor = (h: H, model: Model, id: string): Html => {
    const page = model.pages.find((p) => p.id === id);
    const step = model.fields["preview.step"] || "settings";
    const crumbs = [
        { label: "Status pages", href: "/status-pages" },
        { label: page?.title ?? "Status page" },
    ];
    return shell(
        h,
        model,
        page === undefined
            ? [
                  pageHeader(h, "Status page"),
                  loading(h, model) ??
                      h.div(
                          [h.Class("card")],
                          [
                              emptyState(
                                  h,
                                  "That status page does not exist",
                                  undefined,
                                  link(h, "/status-pages", "Back to status pages", "btn primary"),
                              ),
                          ],
                      ),
              ]
            : [
                  pageHeader(h, page.title, h.span([h.Class("mono")], [`/status/${page.slug}`]), [
                      link(h, `/status/${page.slug}`, "View page", "btn secondary"),
                      h.button(
                          [
                              h.Type("submit"),
                              h.Class("btn primary"),
                              h.Attribute("form", `page-form-${page.id}`),
                              h.Disabled(isBusy(model, "form:pageset")),
                              h.AriaBusy(isBusy(model, "form:pageset")),
                          ],
                          [isBusy(model, "form:pageset") ? "Saving…" : "Save"],
                      ),
                  ]),
                  // Beside each other on a wide screen; one step each on a narrow one.
                  segmented(
                      h,
                      "Editor step",
                      "preview.step",
                      step,
                      [
                          ["settings", "Settings"],
                          ["preview", "Preview"],
                      ],
                      "editor-steps",
                  ),
                  h.div(
                      [h.Class("editor-split"), h.DataAttribute("step", step)],
                      [
                          h.div(
                              [h.Class("editor-settings")],
                              [
                                  pageForm(h, model, page),
                                  groupsSection(h, model, page),
                                  accessSection(h, model, page),
                                  domainSection(h, model, page),
                                  updatesSection(h, model, page),
                                  subscribersSection(h, model, page),
                              ],
                          ),
                          previewPane(h, model, page),
                      ],
                  ),
                  groupDialog(h, model, page),
                  postDialog(h, model, page),
              ],
        crumbs,
        "editor",
    );
};

const pageDialog = (h: H, model: Model): Html =>
    dialog(h, {
        open: model.creating === "page",
        title: "New status page",
        description: "Give it a title and an address; add groups of monitors after.",
        onClose: Message.ClickedCloseCreate(),
        onSubmit: Message.SubmittedPage(),
        body:
            model.creating !== "page"
                ? []
                : [
                      h.div(
                          [h.Class("fields")],
                          [
                              textField(h, model, {
                                  key: "page.title",
                                  label: "Title",
                                  placeholder: "Acme status",
                                  required: true,
                              }),
                              textField(h, model, {
                                  key: "page.slug",
                                  label: "Address",
                                  placeholder: "acme",
                                  required: true,
                                  mono: true,
                                  hint: "Public at /status/<address>. It must be unique.",
                              }),
                              textField(h, model, {
                                  key: "page.description",
                                  label: "Description",
                                  wide: true,
                                  hint: "Optional",
                              }),
                          ],
                      ),
                      problem(h, model, "form:page"),
                  ],
        footer: [
            button(h, "Cancel", Message.ClickedCloseCreate()),
            submitButton(h, "Create page", isBusy(model, "form:page")),
        ],
    });

export const statusPages = (h: H, model: Model): Html => {
    return shell(
        h,
        model,
        [
            heading(
                h,
                "Status pages",
                "A public page for your customers. Anyone with the link can read it; it shows only what you put on it.",
                { label: "New status page", kind: "page" },
            ),
            loading(h, model) ??
                listCard(
                    h,
                    "Status pages",
                    model.pages.map((p) =>
                        listRow(h, p.id, {
                            title: link(h, `/status-pages/${p.id}`, p.title),
                            meta: [meta(h, `/status/${p.slug}`, true)],
                            end: [
                                link(h, `/status/${p.slug}`, "Open", "btn ghost"),
                                rowMenu(h, `Actions for ${p.title}`, [
                                    {
                                        label: "Edit",
                                        message: Message.ClickedOpenPage({ id: p.id }),
                                    },
                                    {
                                        label: "Delete",
                                        danger: true,
                                        message: Message.ClickedAskDelete({
                                            kind: "page",
                                            id: p.id,
                                            name: p.title,
                                        }),
                                    },
                                ]),
                            ],
                        }),
                    ),
                    emptyState(
                        h,
                        "No status pages yet.",
                        "Create one, then add groups of monitors to it.",
                        createButton(h, { label: "New status page", kind: "page" }),
                    ),
                ),
            problem(h, model, "form:list"),
            pageDialog(h, model),
        ].filter((x): x is Html => x !== null),
    );
};

const windowDialog = (h: H, model: Model, kind: string): Html =>
    dialog(h, {
        open: model.creating === "window",
        title: "Schedule maintenance",
        description: "Once, on a repeat, or as a switch you flip by hand.",
        size: "lg",
        onClose: Message.ClickedCloseCreate(),
        onSubmit: Message.SubmittedWindow(),
        body:
            model.creating !== "window"
                ? []
                : [
                      h.div(
                          [h.Class("fields")],
                          [
                              textField(h, model, {
                                  key: "win.title",
                                  label: "Title",
                                  placeholder: "Database upgrade",
                                  required: true,
                                  wide: true,
                              }),
                              selectField(h, model, {
                                  key: "win.kind",
                                  label: "Repeats",
                                  choices: [
                                      ["once", "Once"],
                                      ["daily", "Every day"],
                                      ["weekly", "Every week"],
                                      ["monthly", "Every month"],
                                      ["manual", "Manual (a switch)"],
                                  ],
                                  fallback: "once",
                              }),
                              ...(kind === "once"
                                  ? [
                                        textField(h, model, {
                                            key: "win.start",
                                            label: "Starts",
                                            type: "datetime-local",
                                            required: true,
                                        }),
                                        textField(h, model, {
                                            key: "win.end",
                                            label: "Ends",
                                            type: "datetime-local",
                                            required: true,
                                        }),
                                    ]
                                  : kind === "manual"
                                    ? []
                                    : [
                                          textField(h, model, {
                                              key: "win.time",
                                              label: "Starts at",
                                              type: "time",
                                              fallback: "02:00",
                                              required: true,
                                          }),
                                          textField(h, model, {
                                              key: "win.duration",
                                              label: "Lasts (minutes)",
                                              type: "number",
                                              fallback: "60",
                                              required: true,
                                          }),
                                          textField(h, model, {
                                              key: "win.tz",
                                              label: "Time zone",
                                              placeholder: "Europe/Berlin",
                                              fallback: browserZone(),
                                              required: true,
                                              hint: "The clock above is read in this zone, daylight saving included.",
                                          }),
                                          ...(kind === "monthly"
                                              ? [
                                                    textField(h, model, {
                                                        key: "win.monthDays",
                                                        label: "Days of the month",
                                                        placeholder: "1, 15, 31",
                                                        required: true,
                                                        hint: "A day the month lacks falls on its last day.",
                                                    }),
                                                ]
                                              : []),
                                          textField(h, model, {
                                              key: "win.from",
                                              label: "Active from (optional)",
                                              type: "date",
                                          }),
                                          textField(h, model, {
                                              key: "win.until",
                                              label: "Active until (optional)",
                                              type: "date",
                                          }),
                                      ]),
                          ],
                      ),
                      kind === "weekly"
                          ? checks(
                                h,
                                model,
                                "win.weekdays",
                                "Days of the week",
                                WEEKDAY_CHOICES,
                                "",
                            )
                          : h.empty,
                      checks(
                          h,
                          model,
                          "win.monitors",
                          "Monitors affected",
                          monitorChoices(model),
                          "Add a monitor first.",
                      ),
                      problem(h, model, "form:window"),
                  ],
        footer: [
            button(h, "Cancel", Message.ClickedCloseCreate()),
            submitButton(h, "Schedule", isBusy(model, "form:window")),
        ],
    });

export const maintenance = (h: H, model: Model): Html => {
    const names = new Map(model.monitors.map((m) => [m.id, m.name]));
    const phase = (w: Model["windows"][number]) =>
        !w.active
            ? "Switched off"
            : isActive(w as unknown as Schedule, model.now)
              ? "Active now"
              : w.kind === "once"
                ? model.now < w.startsAt
                    ? "Upcoming"
                    : "Finished"
                : "Scheduled";
    const kind = model.fields["win.kind"] || "once";
    return shell(
        h,
        model,
        [
            heading(
                h,
                "Maintenance",
                "During a window, failures raise no incident and send no alert, and the monitor shows as in maintenance.",
                { label: "Schedule maintenance", kind: "window" },
            ),
            loading(h, model) ??
                listCard(
                    h,
                    "Maintenance windows",
                    model.windows.map((w) =>
                        listRow(h, w.id, {
                            title: w.title,
                            meta: [
                                meta(h, describeWindow(w)),
                                meta(
                                    h,
                                    w.monitorIds
                                        .map((id) => names.get(id) ?? "a deleted monitor")
                                        .join(", "),
                                ),
                            ],
                            end: [
                                pill(
                                    h,
                                    phase(w) === "Active now"
                                        ? "maintenance"
                                        : phase(w) === "Upcoming"
                                          ? "warn"
                                          : "neutral",
                                    phase(w),
                                ),
                                rowMenu(h, `Actions for ${w.title}`, [
                                    {
                                        label:
                                            w.kind === "manual"
                                                ? w.active
                                                    ? "End maintenance"
                                                    : "Start maintenance"
                                                : w.active
                                                  ? "Switch off"
                                                  : "Switch on",
                                        message: Message.ClickedToggleWindow({
                                            id: w.id,
                                            active: !w.active,
                                        }),
                                    },
                                    {
                                        label: "Delete",
                                        danger: true,
                                        message: Message.ClickedAskDelete({
                                            kind: "window",
                                            id: w.id,
                                            name: w.title,
                                        }),
                                    },
                                ]),
                            ],
                        }),
                    ),
                    emptyState(
                        h,
                        "No maintenance windows.",
                        "Schedule one to silence alerts while you work.",
                        createButton(h, { label: "Schedule maintenance", kind: "window" }),
                    ),
                ),
            problem(h, model, "form:list"),
            windowDialog(h, model, kind),
        ].filter((x): x is Html => x !== null),
    );
};
