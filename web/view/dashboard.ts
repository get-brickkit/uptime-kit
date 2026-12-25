import type { Html } from "foldkit/html";
import {
    ago,
    badgeSnippets,
    bucketOf,
    dateTime,
    formatDuration,
    formatMs,
    formatPct,
    stats,
    statusOf,
    summarize,
    type Bucket,
} from "../domain";
import { touchesHost } from "../forms";
import { samePlace } from "../shared/address";
import { hasLocations } from "../shared/locations";
import { MIN_INTERVAL_SEC } from "../shared/logic";
import { Message, type Model } from "../model";
import type { Detail, MonitorView } from "../schemas";
import { legend, loader } from "./dither";
import { dialog } from "./dialog";
import { icon } from "./icons";
import { LOCATION_STATUS } from "./locations";
import { shell } from "./shell";
import {
    badge,
    button,
    checks,
    dayBars,
    heartbeatBar,
    isBusy,
    link,
    listCard,
    listRow,
    meta,
    problem,
    responseChart,
    rowMenu,
    selectField,
    stat,
    submitButton,
    textArea,
    textField,
    type H,
    dot,
    dataTable,
    emptyState,
    kpiStrip,
    pageHeader,
    pill,
    section,
    type Column,
} from "./ui";
import { timingBar } from "./timing";

const downBanner = (h: H, model: Model): Html => {
    const s = summarize(model.monitors);
    const first = model.monitors.find((m) => m.state === "down" && !m.paused && !m.maintenance);
    return s.tone !== "down" || !first
        ? h.empty
        : h.div(
              [h.Class("banner problem"), h.AriaLive("polite")],
              [h.span([], [s.text]), link(h, `/monitors/${first.id}`, `View ${first.name}`)],
          );
};

const headline = (h: H, model: Model): Html => {
    const t = stats(model.monitors);
    return kpiStrip(h, [
        stat(h, "Up", String(t.up), t.waiting > 0 ? `${t.waiting} waiting` : undefined),
        stat(h, "Down", String(t.down)),
        stat(h, "Uptime, 24 h", formatPct(t.uptime24h)),
        stat(h, "Avg response", formatMs(t.avgLatencyMs)),
    ]);
};

const tagChips = (h: H, m: MonitorView): Html =>
    m.tags.length === 0
        ? h.empty
        : h.span(
              [h.Class("tags")],
              m.tags.map((x) =>
                  h.span(
                      [
                          h.Class("badge tone-idle"),
                          h.Style({ "border-left": `3px solid ${x.color}` }),
                      ],
                      [x.name],
                  ),
              ),
          );

const COLUMNS: readonly Column[] = [
    { header: "Monitor", className: "col-name" },
    { header: "Status", className: "col-status" },
    { header: "Last 30 checks", className: "col-beats" },
    { header: "Uptime, 24 h", align: "right", className: "col-uptime" },
    { header: "Response", align: "right", className: "col-response" },
];

const row = (h: H, model: Model, m: MonitorView) => {
    const status = statusOf(m, isBusy(model, `check:${m.id}`));
    return {
        key: m.id,
        className: "monitor",
        cells: [
            h.div(
                [h.Class("monitor-main")],
                [
                    h.a([h.Href(`/monitors/${m.id}`), h.Class("monitor-name")], [m.name]),
                    h.span(
                        [h.Class("target mono"), h.Title(m.target)],
                        [m.target.replace(/^(https?|wss?):\/\//, "")],
                    ),
                    m.description ? h.span([h.Class("muted small")], [m.description]) : h.empty,
                    tagChips(h, m),
                ],
            ),
            h.span([h.Class(`status tone-${status.tone}`)], [dot(h, status.tone), status.label]),
            heartbeatBar(h, m, 30),
            h.span([h.Class("num")], [formatPct(m.uptime24h)]),
            h.span([h.Class("num muted")], [m.last?.ok ? formatMs(m.last.latencyMs) : "n/a"]),
        ],
    };
};

const BUCKETS: readonly (readonly [Bucket | "", string])[] = [
    ["", "All"],
    ["up", "Up"],
    ["down", "Down"],
    ["waiting", "Waiting"],
    ["maintenance", "Maintenance"],
    ["paused", "Paused"],
    ["unchecked", "Not checked"],
];

const toolbar = (h: H, model: Model, tags: readonly string[]): Html => {
    const status = model.fields["filter.status"] ?? "";
    return h.div(
        [h.Class("toolbar")],
        [
            h.label(
                [h.Class("search")],
                [
                    icon(h, "search"),
                    h.input([
                        h.Type("search"),
                        h.Value(model.fields["filter.q"] ?? ""),
                        h.Placeholder("Search by name or URL"),
                        h.AriaLabel("Search monitors"),
                        h.OnInput((value) => Message.UpdatedField({ key: "filter.q", value })),
                    ]),
                ],
            ),
            h.div(
                [h.Class("seg"), h.Role("group"), h.AriaLabel("Filter by status")],
                BUCKETS.flatMap(([value, label]) => {
                    const count =
                        value === ""
                            ? model.monitors.length
                            : model.monitors.filter((m) => bucketOf(m) === value).length;
                    // These pass by themselves, so they are offered only while something is in them.
                    const passing = ["waiting", "maintenance", "unchecked"].includes(value);
                    if (passing && count === 0 && status !== value) return [];
                    return [
                        h.button(
                            [
                                h.Type("button"),
                                h.AriaPressed(String(status === value)),
                                h.OnClick(Message.UpdatedField({ key: "filter.status", value })),
                            ],
                            [label, h.span([], [String(count)])],
                        ),
                    ];
                }),
            ),
            tags.length === 0
                ? h.empty
                : selectField(h, model, {
                      key: "filter.tag",
                      label: "Tag",
                      choices: [["", "All"], ...tags.map((x) => [x, x] as const)],
                      fallback: "",
                  }),
        ],
    );
};

const groupedBoard = (h: H, model: Model): Html => {
    const tag = model.fields["filter.tag"] ?? "";
    const status = model.fields["filter.status"] ?? "";
    const q = (model.fields["filter.q"] ?? "").trim().toLowerCase();
    const tags = [...new Set(model.monitors.flatMap((m) => m.tags.map((x) => x.name)))].sort();
    const shown = model.monitors.filter(
        (m) =>
            (tag === "" || m.tags.some((x) => x.name === tag)) &&
            (status === "" || bucketOf(m) === status) &&
            (q === "" || `${m.name} ${m.target}`.toLowerCase().includes(q)),
    );
    const groups = [...new Set(shown.map((m) => m.group))].sort((a, b) =>
        a === "" ? -1 : b === "" ? 1 : a.localeCompare(b),
    );
    return h.div(
        [h.Class("board")],
        [
            toolbar(h, model, tags),
            shown.length === 0
                ? h.div(
                      [h.Class("card")],
                      [emptyState(h, "No monitors match", "Try another search or filter.")],
                  )
                : h.empty,
            ...groups.map((g) =>
                h.section(
                    [h.Class("group")],
                    [
                        g === "" || groups.length === 1 ? h.empty : h.h3([], [g]),
                        h.div(
                            [h.Class("card list-card")],
                            [
                                dataTable(
                                    h,
                                    g === "" ? "Monitors" : `Monitors in ${g}`,
                                    COLUMNS,
                                    shown.filter((m) => m.group === g).map((m) => row(h, model, m)),
                                ),
                            ],
                        ),
                    ],
                ),
            ),
        ],
    );
};

const list = (h: H, model: Model): Html => {
    if (!model.monitorsLoaded)
        return model.errors.overview
            ? h.div(
                  [h.Class("banner problem"), h.Role("alert")],
                  [
                      h.strong([], ["Could not load your monitors."]),
                      h.span([], [` ${model.errors.overview} Trying again in a few seconds.`]),
                  ],
              )
            : loader(h, "Loading your monitors…");
    return h.div(
        [],
        [
            model.errors.overview
                ? h.div(
                      [h.Class("banner problem"), h.Role("alert")],
                      [
                          h.strong([], ["Could not refresh."]),
                          h.span(
                              [],
                              [
                                  ` ${model.errors.overview} The numbers below are from the last update.`,
                              ],
                          ),
                      ],
                  )
                : h.empty,
            model.monitors.length === 0
                ? h.div(
                      [h.Class("card")],
                      [
                          emptyState(
                              h,
                              "Add your first monitor",
                              "Paste a URL. The first check runs within seconds.",
                              button(
                                  h,
                                  "Add monitor",
                                  Message.ClickedOpenCreate({ kind: "monitor" }),
                                  {
                                      variant: "primary",
                                  },
                              ),
                          ),
                      ],
                  )
                : groupedBoard(h, model),
        ],
    );
};

const TYPES = [
    ["http", "Website or API (HTTP)"],
    ["tcp", "TCP port"],
    ["cert", "Certificate expiry (HTTPS)"],
    ["ping", "Ping (ICMP)"],
    ["dns", "DNS record"],
    ["websocket", "WebSocket"],
    ["push", "Heartbeat (push)"],
] as const;

const YES_NO = [
    ["false", "No"],
    ["true", "Yes"],
] as const;
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"].map((x) => [x, x] as const);
const JSON_OPS = ["==", "!=", "contains", "<", ">", "regex"].map((x) => [x, x] as const);
const DNS_TYPES = ["A", "AAAA", "CNAME", "MX", "TXT", "NS"].map((x) => [x, x] as const);

export const pushUrl = (token: string) =>
    `${typeof location === "undefined" ? "https://uptime.example.com" : location.origin}/api/push/${token}`;

const origin = () =>
    typeof location === "undefined" ? "https://uptime.example.com" : location.origin;

const badgesCard = (h: H, model: Model, m: MonitorView): Html =>
    section(
        h,
        {
            title: "Badges",
            level: 3,
            description:
                m.badgeToken === ""
                    ? "Show this monitor's status, uptime and response time as images on a README or a site. Anyone with the address can see them, so they are off until you turn them on."
                    : "Anyone with these addresses sees this monitor's status, uptime and average response time, and nothing else. Add ?label=Text to change the left side.",
        },
        [
            ...(m.badgeToken === ""
                ? []
                : badgeSnippets(origin(), m.badgeToken, m.name).flatMap((b) => [
                      h.p([h.Class("badge-img")], [h.img([h.Src(b.url), h.Alt(b.title)])]),
                      ...(["markdown", "html"] as const).map((kind) =>
                          h.div(
                              [h.Class("snippet")],
                              [
                                  h.div(
                                      [h.Class("snippet-head")],
                                      [
                                          h.span(
                                              [h.Class("muted small")],
                                              [
                                                  `${b.title}, ${kind === "html" ? "HTML" : "Markdown"}`,
                                              ],
                                          ),
                                          button(
                                              h,
                                              model.done[`copy:badge:${kind}:${m.id}:${b.url}`] ??
                                                  "Copy",
                                              Message.ClickedCopy({
                                                  id: `badge:${kind}:${m.id}:${b.url}`,
                                                  text: b[kind],
                                              }),
                                              { aria: `Copy the ${kind} of the ${b.title} badge` },
                                          ),
                                      ],
                                  ),
                                  h.pre([h.Class("snippet-body")], [h.code([], [b[kind]])]),
                              ],
                          ),
                      ),
                  ])),
            h.div(
                [h.Class("actions")],
                m.badgeToken === ""
                    ? [
                          button(
                              h,
                              "Turn on badges",
                              Message.ClickedBadges({ id: m.id, enabled: true, rotate: false }),
                              { busy: isBusy(model, "form:list") },
                          ),
                      ]
                    : [
                          button(
                              h,
                              "New addresses",
                              Message.ClickedBadges({ id: m.id, enabled: true, rotate: true }),
                              { busy: isBusy(model, "form:list") },
                          ),
                          button(
                              h,
                              "Turn off",
                              Message.ClickedBadges({ id: m.id, enabled: false, rotate: false }),
                              { busy: isBusy(model, "form:list") },
                          ),
                      ],
            ),
        ],
    );

const channelChoices = (model: Model) =>
    model.channels.map((c) => ({ value: c.id, label: `${c.name} (${c.kind})` }));

const RULES = [
    ["most", "Most of them fail"],
    ["any", "Any one of them fails"],
    ["all", "All of them fail"],
] as const;

/** Shown once the team has a location of its own. */
const locationChoices = (h: H, model: Model, prefix: string, type: string): Html => {
    const list = model.locations ?? [];
    if (!hasLocations(type) || !list.some((l) => !l.builtin)) return h.empty;
    return section(h, { title: "Locations", level: 3 }, [
        checks(
            h,
            model,
            `${prefix}.locations`,
            "Check it from",
            list.map((l) => ({
                value: l.id,
                label:
                    l.status === "online"
                        ? l.name
                        : `${l.name} (${(LOCATION_STATUS[l.status]?.label ?? l.status).toLowerCase()})`,
            })),
            "",
        ),
        (model.picks[`${prefix}.locations`] ?? []).length < 2
            ? h.empty
            : h.div(
                  [h.Class("fields")],
                  [
                      selectField(h, model, {
                          key: `${prefix}.locationRule`,
                          label: "Down when",
                          choices: RULES,
                          fallback: "most",
                          hint: "Most means more than half of the locations that answered.",
                      }),
                  ],
              ),
    ]);
};

const monitorFields = (
    h: H,
    model: Model,
    prefix: string,
    type: string,
    creating: boolean,
    saved?: MonitorView,
): Html => {
    const f = (name: string) => `${prefix}.${name}`;
    const grid = (title: string, fields: readonly Html[]): Html =>
        fields.length === 0
            ? h.empty
            : section(h, { title, level: 3 }, [h.div([h.Class("fields")], [...fields])]);
    const http = type === "http";
    const url = model.fields[f("url")]?.trim() ?? "";
    const movesHeaders =
        http &&
        saved !== undefined &&
        saved.headerNames.length > 0 &&
        URL.canParse(url) &&
        !samePlace(saved.target, url);
    const movesHost =
        http &&
        saved !== undefined &&
        model.fields[f("headers")] !== undefined &&
        touchesHost(saved.headerNames, model.fields[f("headers")]!);
    const basics = [
        textField(h, model, {
            key: f("name"),
            label: "Name",
            placeholder: "Marketing site",
            required: true,
        }),
        ...(creating
            ? [
                  selectField(h, model, {
                      key: f("type"),
                      label: "What to check",
                      choices: TYPES,
                      fallback: "http",
                  }),
              ]
            : []),
        ...(["tcp", "ping", "dns"].includes(type)
            ? [
                  textField(h, model, {
                      key: f("host"),
                      label: type === "dns" ? "Name to resolve" : "Host",
                      placeholder: type === "dns" ? "example.com" : "db.example.com",
                      required: true,
                      mono: true,
                  }),
              ]
            : []),
        ...(type === "tcp"
            ? [
                  textField(h, model, {
                      key: f("port"),
                      label: "Port",
                      type: "number",
                      placeholder: "5432",
                      required: true,
                  }),
              ]
            : []),
        ...(["http", "cert", "websocket"].includes(type)
            ? [
                  textField(h, model, {
                      key: f("url"),
                      label: "Address",
                      type: "url",
                      placeholder:
                          type === "cert"
                              ? "https://example.com"
                              : type === "websocket"
                                ? "wss://example.com/socket"
                                : "https://example.com/health",
                      required: creating,
                      wide: true,
                      mono: true,
                      hint: creating
                          ? undefined
                          : movesHeaders
                            ? "Another server: type the header values again under Advanced. The saved ones are not sent there."
                            : "Leave empty to keep the current address",
                  }),
              ]
            : []),
        ...(http
            ? [
                  selectField(h, model, {
                      key: f("method"),
                      label: "Method",
                      choices: METHODS,
                      fallback: "GET",
                  }),
                  textField(h, model, {
                      key: f("statusCodes"),
                      label: "OK status codes",
                      placeholder: "200-399",
                      mono: true,
                      hint: "Codes and ranges, such as 200-299,301",
                  }),
              ]
            : []),
        ...(type === "dns"
            ? [
                  selectField(h, model, {
                      key: f("dnsType"),
                      label: "Record type",
                      choices: DNS_TYPES,
                      fallback: "A",
                  }),
                  textField(h, model, {
                      key: f("dnsServer"),
                      label: "Resolver",
                      placeholder: "1.1.1.1",
                      mono: true,
                      hint: "A public IP. Empty uses the server's own",
                  }),
              ]
            : []),
        ...(type === "cert"
            ? [
                  textField(h, model, {
                      key: f("certWarn"),
                      label: "Warn under (days)",
                      type: "number",
                      placeholder: "14",
                      hint: "The monitor goes down when fewer days are left",
                  }),
              ]
            : []),
    ];
    const schedule = [
        textField(h, model, {
            key: f("interval"),
            label: type === "push" ? "Expect a push every (seconds)" : "Check every (seconds)",
            type: "number",
            placeholder: "60",
            hint: `At least ${MIN_INTERVAL_SEC}`,
        }),
        ...(type === "push"
            ? []
            : [
                  textField(h, model, {
                      key: f("timeout"),
                      label: "Timeout (seconds)",
                      type: "number",
                      placeholder: "10",
                  }),
              ]),
        textField(h, model, {
            key: f("retries"),
            label: "Retries before down",
            type: "number",
            placeholder: "1",
        }),
        textField(h, model, {
            key: f("retryInterval"),
            label: "Retry every (seconds)",
            type: "number",
            placeholder: "0",
            hint: "While retrying. 0 waits 20 seconds",
        }),
    ];
    const request = [
        ...(http
            ? [
                  textArea(h, model, f("headers"), "Request headers", "Authorization: Bearer ...", {
                      hint: movesHost
                          ? "Another Host header asks for another site: type the other header values again, and the address if it holds a key."
                          : undefined,
                  }),
                  textArea(h, model, f("body"), "Request body", "optional"),
                  selectField(h, model, {
                      key: f("followRedirects"),
                      label: "Follow redirects",
                      choices: [
                          ["true", "Yes"],
                          ["false", "No"],
                      ],
                      fallback: "true",
                  }),
              ]
            : []),
        ...(http || type === "websocket"
            ? [
                  selectField(h, model, {
                      key: f("ignoreTls"),
                      label: "Ignore TLS errors",
                      choices: YES_NO,
                      fallback: "false",
                  }),
              ]
            : []),
    ];
    const responseChecks = [
        ...(http
            ? [
                  textField(h, model, {
                      key: f("keyword"),
                      label: "Keyword in the page",
                      placeholder: "optional",
                  }),
                  selectField(h, model, {
                      key: f("keywordMode"),
                      label: "The keyword must",
                      choices: [
                          ["include", "appear"],
                          ["exclude", "not appear"],
                      ],
                      fallback: "include",
                  }),
                  textField(h, model, {
                      key: f("jsonPath"),
                      label: "JSON path",
                      placeholder: "data.status or items[0].ok",
                      mono: true,
                      hint: "Check one value of a JSON answer",
                  }),
                  selectField(h, model, {
                      key: f("jsonOp"),
                      label: "The value must be",
                      choices: JSON_OPS,
                      fallback: "==",
                  }),
                  textField(h, model, {
                      key: f("jsonExpected"),
                      label: "Expected value",
                      mono: true,
                  }),
              ]
            : []),
        ...(type === "dns"
            ? [
                  textField(h, model, {
                      key: f("keyword"),
                      label: "Answer must contain",
                      placeholder: "optional",
                  }),
              ]
            : []),
        ...(type === "push" || type === "cert"
            ? []
            : [
                  textField(h, model, {
                      key: f("maxResponse"),
                      label: "Down if slower than (ms)",
                      type: "number",
                      placeholder: "0",
                      hint: "0 is off",
                  }),
              ]),
        ...(type === "push"
            ? []
            : [
                  selectField(h, model, {
                      key: f("invert"),
                      label: "Upside down",
                      choices: YES_NO,
                      fallback: "false",
                  }),
              ]),
    ];
    const more = [
        textField(h, model, { key: f("group"), label: "Group", placeholder: "Production" }),
        textField(h, model, {
            key: f("tags"),
            label: "Tags",
            placeholder: "api, eu:#1d9bf0",
            hint: "Comma separated; add :#rrggbb for a colour",
        }),
        textField(h, model, {
            key: f("resend"),
            label: "Remind every (minutes)",
            type: "number",
            placeholder: "0",
            hint: "Alert again while down. 0 is off",
        }),
        textField(h, model, { key: f("description"), label: "Description", wide: true }),
    ];
    return h.div(
        [h.Class("form-sections")],
        [
            grid("Check", basics),
            grid("Schedule and retries", schedule),
            locationChoices(h, model, prefix, type),
            section(h, { title: "Notifications", level: 3 }, [
                checks(
                    h,
                    model,
                    f("channels"),
                    "Alert these channels",
                    channelChoices(model),
                    "No channels yet. Add one under Notifications.",
                ),
            ]),
            h.details(
                [h.Class("advanced")],
                [
                    h.summary([], ["Advanced"]),
                    h.div(
                        [h.Class("form-sections")],
                        [
                            grid("Request", request),
                            grid("Response checks", responseChecks),
                            grid("More", more),
                        ],
                    ),
                ],
            ),
        ],
    );
};

const addDialog = (h: H, model: Model): Html => {
    const type = model.fields["monitor.new.type"] || "http";
    return dialog(h, {
        open: model.creating === "monitor",
        title: "Add a monitor",
        description: "The first check runs within seconds.",
        size: "lg",
        onClose: Message.ClickedCloseCreate(),
        onSubmit: Message.SubmittedNewMonitor(),
        body:
            model.creating !== "monitor"
                ? []
                : [
                      monitorFields(h, model, "monitor.new", type, true),
                      problem(h, model, "form:monitor"),
                  ],
        footer: [
            button(h, "Cancel", Message.ClickedCloseCreate()),
            submitButton(h, "Add monitor", isBusy(model, "form:monitor")),
        ],
    });
};

const incidentList = (
    h: H,
    model: Model,
    incidents: readonly {
        id: string;
        startedAt: number;
        resolvedAt: number | null;
        durationMs: number | null;
        reason: string;
    }[],
): Html =>
    listCard(
        h,
        "Incidents",
        incidents.map((i) =>
            listRow(h, i.id, {
                title: dateTime(i.startedAt),
                meta: [
                    meta(
                        h,
                        i.resolvedAt === null
                            ? `for ${formatDuration(model.now - i.startedAt)}`
                            : `lasted ${formatDuration(i.durationMs ?? 0)}`,
                    ),
                    ...(i.reason ? [meta(h, i.reason)] : []),
                ],
                end: [
                    pill(
                        h,
                        i.resolvedAt === null ? "down" : "up",
                        i.resolvedAt === null ? "Ongoing" : "Resolved",
                    ),
                ],
            }),
        ),
        emptyState(h, "No incidents", "When a monitor goes down, it is listed here."),
    );

const settingsDialog_ = (h: H, model: Model, m: MonitorView): Html =>
    dialog(h, {
        open: model.editing === m.id,
        title: "Monitor settings",
        description: m.name,
        size: "lg",
        onClose: Message.ClickedCancelEdit(),
        onSubmit: Message.SubmittedSettings({ id: m.id }),
        body:
            model.editing !== m.id
                ? []
                : [
                      monitorFields(h, model, "set", m.type, false, m),
                      badgesCard(h, model, m),
                      problem(h, model, "form:settings"),
                  ],
        footer: [
            button(
                h,
                "Delete monitor",
                Message.ClickedAskDelete({ kind: "monitor", id: m.id, name: m.name }),
                { variant: "ghost", busy: isBusy(model, "form:list") },
            ),
            h.span([h.Class("grow")], []),
            button(h, "Cancel", Message.ClickedCancelEdit()),
            submitButton(h, "Save", isBusy(model, "form:settings")),
        ],
    });

const detailActions = (h: H, model: Model, m: MonitorView): readonly Html[] => {
    const checking = isBusy(model, `check:${m.id}`);
    return [
        m.type === "push"
            ? h.empty
            : button(h, checking ? "Checking" : "Check now", Message.ClickedCheck({ id: m.id }), {
                  variant: "primary",
                  busy: checking,
              }),
        button(
            h,
            m.paused ? "Resume" : "Pause",
            Message.ClickedPause({ id: m.id, paused: !m.paused }),
            { busy: isBusy(model, "form:list") },
        ),
        rowMenu(h, "More actions", [
            { label: "Settings", message: Message.ClickedEditMonitor({ id: m.id }) },
            {
                label: "Delete",
                message: Message.ClickedAskDelete({ kind: "monitor", id: m.id, name: m.name }),
                danger: true,
            },
        ]),
    ];
};

const LEGEND_BARS = [
    ["up", "Up"],
    ["warn", "Degraded"],
    ["down", "Down"],
    ["maint", "Maintenance"],
    ["none", "No data"],
] as const;

/** Why nothing checks a monitor, in words. */
const uncheckedReason = (model: Model, m: MonitorView) => {
    const gone = (model.locations ?? []).filter(
        (l) => m.locationIds.includes(l.id) && l.status !== "online",
    );
    return gone.length === m.locationIds.length
        ? `${gone.map((l) => l.name).join(", ")}: ${gone.length === 1 ? "not connected" : "none of them connected"}.`
        : "No location has answered lately.";
};

type Seen = Detail["locations"][number];

const locationList = (h: H, model: Model, list: readonly Seen[]): Html =>
    section(h, { title: "Each location" }, [
        listCard(
            h,
            "Locations of this monitor",
            list.map((l) => {
                const status = LOCATION_STATUS[l.status];
                return listRow(h, l.id, {
                    title: l.name,
                    meta: [
                        meta(
                            h,
                            l.last === null
                                ? "No result in the last 24 hours"
                                : `${l.last.ok ? formatMs(l.last.latencyMs) : (l.last.error ?? "failed")}, ${ago(model.now, l.last.at)}`,
                        ),
                    ],
                    end: [
                        l.status !== "online" && status
                            ? pill(h, status.tone, status.label)
                            : l.last === null
                              ? h.empty
                              : pill(h, l.last.ok ? "up" : "down", l.last.ok ? "Up" : "Down"),
                    ],
                });
            }),
            h.empty,
        ),
    ]);

/** The combined result, or what one location saw, for the chart and the recent checks. */
const viewSwitch = (h: H, m: MonitorView, list: readonly Seen[], current: string): Html =>
    list.length < 2
        ? h.empty
        : h.div(
              [h.Class("toolbar")],
              [
                  h.div(
                      [h.Class("seg"), h.Role("group"), h.AriaLabel("Show results from")],
                      [{ id: "", name: "Combined" }, ...list].map((l) =>
                          h.button(
                              [
                                  h.Type("button"),
                                  h.AriaPressed(String(current === l.id)),
                                  h.OnClick(
                                      Message.UpdatedField({ key: `view.${m.id}`, value: l.id }),
                                  ),
                              ],
                              [l.name],
                          ),
                      ),
                  ),
              ],
          );

const detailBody = (h: H, model: Model, m: MonitorView): readonly Html[] => {
    const detail = model.detail?.id === m.id ? model.detail.data : null;
    const one = detail?.locations.find((l) => l.id === model.fields[`view.${m.id}`]);
    return [
        problem(h, model, `check:${m.id}`),
        problem(h, model, "form:list"),
        m.state === "down" && m.downSince !== null
            ? h.p(
                  [h.Class("banner problem")],
                  [
                      `Down for ${formatDuration(model.now - m.downSince)}${m.last?.error ? `: ${m.last.error.replace(/^Down from /, "from ")}` : ""}`,
                  ],
              )
            : m.failures > 0 && !m.maintenance
              ? h.p(
                    [h.Class("banner warn")],
                    [
                        `The last check failed${m.last?.error ? ` (${m.last.error})` : ""}. Retrying: ${m.failures} of ${m.retries} before it counts as down.`,
                    ],
                )
              : h.empty,
        m.unchecked && !m.maintenance
            ? h.p(
                  [h.Class("banner warn"), h.Role("status")],
                  [
                      `Nothing checks this monitor. ${uncheckedReason(model, m)} What you see is the last result.`,
                  ],
              )
            : h.empty,
        m.undecided && !m.maintenance
            ? h.p(
                  [h.Class("banner warn"), h.Role("status")],
                  [
                      "Too few locations answered the last time to decide. The state is the one before, and they are asked again soon.",
                  ],
              )
            : h.empty,
        m.maintenance
            ? h.p(
                  [h.Class("banner info")],
                  [
                      "In a maintenance window: failures are recorded but raise no incident or alert.",
                  ],
              )
            : h.empty,
        m.description || m.group || m.tags.length > 0
            ? h.div(
                  [h.Class("detail-meta")],
                  [
                      m.description ? h.p([h.Class("muted")], [m.description]) : h.empty,
                      m.group ? h.span([h.Class("muted small")], [`Group: ${m.group}`]) : h.empty,
                      tagChips(h, m),
                  ],
              )
            : h.empty,
        m.type === "push" && m.pushToken !== ""
            ? section(
                  h,
                  {
                      title: "Push address",
                      description: `Call it at least every ${m.intervalSec} seconds with GET or POST. Add ?status=down&msg=... to report a failure.`,
                  },
                  [
                      h.div(
                          [h.Class("snippet")],
                          [
                              h.div(
                                  [h.Class("snippet-head")],
                                  [
                                      h.span([h.Class("muted small")], ["Push URL"]),
                                      button(
                                          h,
                                          model.done[`copy:push:${m.id}`] ?? "Copy",
                                          Message.ClickedCopy({
                                              id: `push:${m.id}`,
                                              text: pushUrl(m.pushToken),
                                          }),
                                          { aria: "Copy the push URL" },
                                      ),
                                  ],
                              ),
                              h.pre(
                                  [h.Class("snippet-body")],
                                  [h.code([], [pushUrl(m.pushToken)])],
                              ),
                          ],
                      ),
                  ],
              )
            : h.empty,
        kpiStrip(h, [
            stat(h, "Uptime, 24 h", formatPct(m.uptime24h)),
            stat(h, "Uptime, 30 days", formatPct(m.uptime30d)),
            stat(h, "Avg response", formatMs(m.avgLatencyMs)),
            m.type === "cert"
                ? stat(
                      h,
                      "Certificate",
                      m.last?.certDaysLeft == null ? "n/a" : `${m.last.certDaysLeft} days left`,
                      `warns under ${m.certWarnDays} days`,
                  )
                : stat(
                      h,
                      "Current response",
                      m.last?.ok ? formatMs(m.last.latencyMs) : "n/a",
                      m.last ? `checked ${ago(model.now, m.last.at)}` : "not checked yet",
                  ),
        ]),
        detail ? viewSwitch(h, m, detail.locations, one?.id ?? "") : h.empty,
        section(h, { title: "Response time", variant: "card" }, [
            detail
                ? responseChart(h, (one ?? detail).series, model.now, model.fields, `chart:${m.id}`)
                : model.errors[`detail:${m.id}`]
                  ? h.p(
                        [h.Class("problem"), h.Role("alert")],
                        [`Could not load the chart: ${model.errors[`detail:${m.id}`]}`],
                    )
                  : loader(h, "Loading chart…"),
            timingBar(
                h,
                (one ?? detail)?.timing ?? null,
                (one ?? detail)?.avgTimingOf === "failed",
            ),
        ]),
        h.div(
            [h.Class("stack")],
            [
                section(h, { title: "Recent checks" }, [
                    heartbeatBar(h, one ? { ...m, heartbeats: one.recent } : m),
                ]),
                detail ? section(h, { title: "Last 30 days" }, [dayBars(h, detail.days)]) : h.empty,
                legend(h, LEGEND_BARS),
            ],
        ),
        detail && detail.locations.length > 0 ? locationList(h, model, detail.locations) : h.empty,
        section(h, { title: "Incidents" }, [
            detail ? incidentList(h, model, detail.incidents) : loader(h, "Loading…"),
        ]),
        settingsDialog_(h, model, m),
    ];
};

export const home = (h: H, model: Model): Html =>
    shell(h, model, [
        pageHeader(
            h,
            h.span(
                [],
                [
                    "Monitors",
                    model.monitorsLoaded
                        ? h.span([h.Class("page-count")], [String(model.monitors.length)])
                        : h.empty,
                ],
            ),
            "Every check, its status and how it did over the last day.",
            [
                link(h, "/import", "Import", "btn secondary"),
                button(h, "Add monitor", Message.ClickedOpenCreate({ kind: "monitor" }), {
                    variant: "primary",
                }),
            ],
        ),
        downBanner(h, model),
        headline(h, model),
        list(h, model),
        addDialog(h, model),
    ]);

export const monitor = (h: H, model: Model, id: string): Html => {
    const m = model.monitors.find((x) => x.id === id);
    return shell(
        h,
        model,
        [
            pageHeader(
                h,
                h.span(
                    [h.Class("title-line")],
                    [
                        m?.name ?? "Monitor",
                        m ? badge(h, statusOf(m, isBusy(model, `check:${m.id}`))) : h.empty,
                    ],
                ),
                m ? h.span([h.Class("mono")], [m.target]) : undefined,
                m ? detailActions(h, model, m) : [],
            ),
            ...(m
                ? detailBody(h, model, m)
                : [
                      model.monitorsLoaded
                          ? h.section(
                                [h.Class("card")],
                                [
                                    emptyState(
                                        h,
                                        "That monitor does not exist",
                                        undefined,
                                        link(h, "/", "Back to your monitors", "btn primary"),
                                    ),
                                ],
                            )
                          : loader(h, "Loading…"),
                  ]),
            addDialog(h, model),
        ],
        [{ label: "Monitors", href: "/" }, { label: m?.name ?? "Monitor" }],
    );
};
