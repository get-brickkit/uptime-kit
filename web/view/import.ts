import type { Html } from "foldkit/html";
import { Message, type Model } from "../model";
import type { ImportPreview, ImportReport } from "../schemas";
import { icon } from "./icons";
import { shell } from "./shell";
import {
    button,
    formFooter,
    isBusy,
    link,
    pageHeader,
    problem,
    section,
    submitButton,
    textArea,
    textField,
    type H,
} from "./ui";

export const IMPORT_SOURCES = [
    ["uptime-kuma", "Uptime Kuma"],
    ["gatus", "Gatus"],
    ["checkmate", "Checkmate"],
] as const;

const HELP: Record<string, { accept: string; text: string; guide: string }> = {
    "uptime-kuma": {
        accept: ".json,.db,.sqlite,.sqlite3",
        text: "Upload the backup JSON (Settings > Backup > Export, up to 5 MB) or the data/kuma.db file (up to 50 MB). Stop Uptime Kuma before you copy that file. A kuma.db also brings status pages, maintenance and the last 90 days of history.",
        guide: "/guides/uptime-kuma",
    },
    gatus: {
        accept: ".yaml,.yml,.json",
        text: "Upload your config.yaml or paste it below. Up to 5 MB.",
        guide: "/guides/gatus",
    },
    checkmate: {
        accept: ".json",
        text: "Upload the monitors export (Export > JSON), or let Wakebird read your running Checkmate with your login. Up to 5 MB.",
        guide: "/guides/checkmate",
    },
};

const isAdmin = (model: Model) =>
    model.workspace?.role === "owner" || model.workspace?.role === "admin";

const SHOWN = 100;

const table = (
    h: H,
    head: readonly string[],
    rows: readonly (readonly string[])[],
    limit = SHOWN,
): Html =>
    h.div(
        [h.Class("import-table"), h.Tabindex(0), h.Role("region"), h.AriaLabel(head.join(", "))],
        [
            h.table(
                [h.Class("dns")],
                [
                    h.thead(
                        [],
                        [
                            h.tr(
                                [],
                                head.map((c) => h.th([], [c])),
                            ),
                        ],
                    ),
                    h.tbody(
                        [],
                        rows
                            .slice(0, limit)
                            .map((r) =>
                                h.tr(
                                    [],
                                    r.map((c) => h.td([], [c])),
                                ),
                            )
                            .concat(
                                rows.length > limit
                                    ? [h.tr([], [h.td([], [`and ${rows.length - limit} more`])])]
                                    : [],
                            ),
                    ),
                ],
            ),
        ],
    );

const list = (h: H, title: string, items: readonly string[]): Html =>
    items.length === 0
        ? h.empty
        : h.section(
              [h.Class("import-list")],
              [
                  h.h3([], [title]),
                  h.ul(
                      [h.Class("muted")],
                      items
                          .slice(0, SHOWN)
                          .concat(items.length > SHOWN ? [`and ${items.length - SHOWN} more`] : [])
                          .map((i) => h.li([], [i])),
                  ),
              ],
          );

const KINDS: Record<string, readonly [one: string, many: string]> = {
    monitor: ["monitor", "monitors"],
    channel: ["notification channel", "notification channels"],
    page: ["status page", "status pages"],
    line: ["line of a status page", "lines of status pages"],
    window: ["maintenance window", "maintenance windows"],
};

/** Never cut short: what is not listed here would be lost without a word. One entry for each reason keeps it readable. */
const leftOut = (h: H, title: string, skipped: ImportPreview["skipped"]): Html => {
    if (skipped.length === 0) return h.empty;
    const reasons = Map.groupBy(skipped, (x) => `${x.kind}\n${x.reason}`);
    return h.section(
        [h.Class("import-list")],
        [
            h.h3([], [`${title} (${skipped.length})`]),
            h.ul(
                [],
                [...reasons.values()].map((all) => {
                    const { kind, reason } = all[0]!;
                    const [one, many] = KINDS[kind] ?? [kind, kind];
                    return h.li(
                        [],
                        [
                            h.strong([], [`${all.length} ${all.length === 1 ? one : many}: `]),
                            `${reason}. `,
                            h.span([h.Class("muted")], [all.map((x) => x.name).join(", ")]),
                        ],
                    );
                }),
            ),
        ],
    );
};

const warningList = (h: H, warnings: readonly string[]): Html =>
    warnings.length === 0
        ? h.empty
        : h.section(
              [h.Class("import-list")],
              [
                  h.h3([], [`Warnings (${warnings.length})`]),
                  h.ul(
                      [h.Class("warnings")],
                      warnings.map((w) => h.li([], [w])),
                  ),
              ],
          );

/** "C:\\fakepath\\kuma.db" is what a file input reports; the name is the last part. */
const baseName = (path: string) => path.split(/[\\/]/).pop() ?? path;

const dropzone = (h: H, model: Model, source: string, accept: string, disabled: boolean): Html => {
    const key = `import.file.${source}`;
    const chosen = baseName(model.fields[key] ?? "");
    const kinds = accept
        .split(",")
        .map((k) => k.replace(".", "").toUpperCase())
        .join(", ");
    return h.div(
        [h.Class("field wide")],
        [
            h.span([h.Class("label")], ["File"]),
            h.keyed("div")(
                `file:${source}`,
                [h.Class(`dropzone${chosen ? " chosen" : ""}${disabled ? " off" : ""}`)],
                [
                    h.input([
                        h.Type("file"),
                        h.Id("import-file"),
                        h.Accept(accept),
                        h.Disabled(disabled),
                        h.AriaLabel(chosen ? `File: ${chosen}. Choose another` : "Choose a file"),
                        h.OnChange((value) => Message.UpdatedField({ key, value })),
                    ]),
                    h.span([h.Class("dropzone-icon")], [icon(h, chosen ? "check" : "import")]),
                    chosen
                        ? h.span(
                              [h.Class("dropzone-text")],
                              [
                                  h.strong([], [chosen]),
                                  h.span(
                                      [h.Class("muted")],
                                      ["Drop another file or click to change it"],
                                  ),
                              ],
                          )
                        : h.span(
                              [h.Class("dropzone-text")],
                              [
                                  h.strong([], ["Drop a file here, or ", h.u([], ["choose one"])]),
                                  h.span([h.Class("muted")], [kinds]),
                              ],
                          ),
                ],
            ),
        ],
    );
};

const sourceForm = (h: H, model: Model, source: string): Html => {
    const help = HELP[source]!;
    const live = source === "checkmate" && (model.fields["import.url"] ?? "").trim() !== "";
    return h.form(
        [h.Class("form"), h.OnSubmit(Message.SubmittedImportPreview())],
        [
            h.p(
                [h.Class("muted")],
                [help.text, " ", link(h, help.guide, "Step by step guide", "")],
            ),
            h.div(
                [h.Class("fields")],
                [
                    dropzone(h, model, source, help.accept, live),
                    source === "gatus"
                        ? textArea(h, model, "import.text", "Or paste config.yaml")
                        : h.empty,
                ],
            ),
            source === "checkmate"
                ? h.div(
                      [h.Class("fields")],
                      [
                          textField(h, model, {
                              key: "import.url",
                              label: "Or read it from your server",
                              type: "url",
                              placeholder: "https://checkmate.example.com",
                              hint: "Wakebird signs in once and reads your monitors, notifications, status pages and maintenance. The password is not stored.",
                              wide: true,
                          }),
                          textField(h, model, {
                              key: "import.email",
                              label: "Checkmate email",
                              type: "email",
                              autocomplete: "off",
                          }),
                          textField(h, model, {
                              key: "import.password",
                              label: "Checkmate password",
                              type: "password",
                              autocomplete: "off",
                          }),
                      ],
                  )
                : h.empty,
            problem(h, model, "import:preview"),
            formFooter(h, [submitButton(h, "Read the file", isBusy(model, "import:preview"))]),
        ],
    );
};

const previewView = (h: H, model: Model, p: ImportPreview): Html => {
    const c = p.counts;
    return section(
        h,
        {
            title: "Ready to import",
            variant: "card",
            description: `${c.monitors} monitors, ${c.channels} notification channels, ${c.pages} status pages and ${c.windows} maintenance windows${c.historyDays > 0 ? `, with ${c.historyDays} days of history` : ""}. Nothing has been created yet. Monitors that are already there are kept.`,
        },
        [
            leftOut(h, "Left out", p.skipped),
            warningList(h, p.warnings),
            p.monitors.length > 0
                ? table(
                      h,
                      ["Monitor", "Type", "Target", "Group"],
                      p.monitors.map((m) => [m.name, m.type, m.target, m.group]),
                  )
                : h.empty,
            list(
                h,
                "Notification channels",
                p.channels.map((x) => `${x.name} (${x.kind})`),
            ),
            list(
                h,
                "Status pages",
                p.pages.map(
                    (x) =>
                        `${x.title}: ${x.groups} groups${x.domain ? `, domain ${x.domain}` : ""}`,
                ),
            ),
            list(
                h,
                "Maintenance",
                p.windows.map((x) => `${x.title} (${x.kind})`),
            ),
            isAdmin(model)
                ? h.empty
                : h.p(
                      [h.Class("banner problem"), h.Role("status")],
                      ["Only an owner or admin can import. Ask one of them to run it."],
                  ),
            problem(h, model, "import:apply"),
            formFooter(h, [
                button(h, "Start over", Message.ClickedImportAgain()),
                h.span([h.Class("grow")], []),
                button(h, "Import now", Message.ClickedImportApply(), {
                    variant: "primary",
                    busy: isBusy(model, "import:apply"),
                    disabled:
                        !isAdmin(model) || c.monitors + c.channels + c.pages + c.windows === 0,
                }),
            ]),
        ],
    );
};

const reportView = (h: H, r: ImportReport): Html => {
    const made = r.created;
    return section(h, { title: "Import finished", variant: "card" }, [
        h.p(
            [h.Role("status")],
            [
                `Created ${made.monitors} monitors, ${made.channels} channels, ${made.pages} status pages and ${made.windows} maintenance windows.`,
            ],
        ),
        r.errors.length > 0
            ? h.section(
                  [h.Class("import-list")],
                  [
                      h.h3([], ["Failed"]),
                      h.ul(
                          [h.Class("problem")],
                          r.errors.map((e) => h.li([], [`${e.name} (${e.kind}): ${e.error}`])),
                      ),
                  ],
              )
            : h.empty,
        r.pushUrls.length > 0
            ? h.section(
                  [h.Class("import-list")],
                  [
                      h.h3([], ["Push URLs: point each job at its new address"]),
                      table(
                          h,
                          ["Monitor", "URL"],
                          r.pushUrls.map((u) => [u.name, u.url]),
                          Infinity,
                      ),
                  ],
              )
            : h.empty,
        r.domains.length > 0
            ? h.section(
                  [h.Class("import-list")],
                  [
                      h.h3(
                          [],
                          ["Custom domains: add this TXT record, then verify on the status page"],
                      ),
                      table(
                          h,
                          ["Page", "TXT name", "Value"],
                          r.domains.map((d) => [d.page, d.record, d.value]),
                      ),
                  ],
              )
            : h.empty,
        leftOut(h, "Left out or already there", r.skipped),
        warningList(h, r.warnings),
        formFooter(h, [
            button(h, "Import another", Message.ClickedImportAgain()),
            h.span([h.Class("grow")], []),
            link(h, "/", "See your monitors", "btn primary"),
        ]),
    ]);
};

export const importPage = (h: H, model: Model): Html => {
    const source = model.fields["import.source"] || "uptime-kuma";
    return shell(h, model, [
        pageHeader(
            h,
            "Import",
            "Move your monitors, alerts, status pages and maintenance over from another tool. You see what will be created before anything is.",
        ),
        model.importReport !== null
            ? reportView(h, model.importReport)
            : model.importPreview !== null
              ? previewView(h, model, model.importPreview)
              : h.div(
                    [h.Class("stack")],
                    [
                        h.div(
                            [h.Class("tab-bar"), h.Role("group"), h.AriaLabel("Import from")],
                            IMPORT_SOURCES.map(([value, label]) =>
                                h.button(
                                    [
                                        h.Type("button"),
                                        h.Class("tab"),
                                        h.AriaPressed(value === source ? "true" : "false"),
                                        h.OnClick(Message.ClickedImportSource({ source: value })),
                                    ],
                                    [label],
                                ),
                            ),
                        ),
                        sourceForm(h, model, source),
                    ],
                ),
    ]);
};
