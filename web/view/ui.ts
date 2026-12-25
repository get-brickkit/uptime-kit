import { MONITOR_KINDS } from "../shared/monitor-types";
import type { Html, HtmlBuilder } from "foldkit/html";
import {
    dateTime,
    chartGeometry,
    clockTime,
    dayTone,
    formatMs,
    formatPct,
    type ChartGeometry,
    type ChartPoint,
    type Status,
    type Tone,
} from "../domain";
import { Message, type Model } from "../model";
import type { MonitorView } from "../schemas";
import { dayCell, tick, type Kind } from "./dither";
import { icon } from "./icons";
import { sdk } from "./sdk";
import { timingWords, tipTiming } from "./timing";

export type H = HtmlBuilder<Message>;

export const dot = (h: H, tone: Tone): Html =>
    h.span([h.Class(`dot tone-${tone}`), h.AriaHidden(true)], []);

export const pill = (h: H, tone: Tone | "neutral", label: string): Html =>
    h.span(
        [h.Class(`badge tone-${tone === "neutral" ? "idle" : tone}`)],
        [tone === "neutral" ? h.empty : dot(h, tone), h.span([], [label])],
    );

export const badge = (h: H, status: Status): Html => pill(h, status.tone, status.label);

export const link = (h: H, href: string, label: string | Html, className = ""): Html =>
    h.a([h.Href(href), h.Class(className)], [label]);

export const pageHeader = (
    h: H,
    title: string | Html,
    description?: string | Html,
    actions: readonly Html[] = [],
): Html =>
    h.header(
        [h.Class("page-head")],
        [
            h.div(
                [h.Class("page-title")],
                [h.h1([], [title]), description ? h.p([h.Class("muted")], [description]) : h.empty],
            ),
            actions.length ? h.div([h.Class("page-actions")], [...actions]) : h.empty,
        ],
    );

export const section = (
    h: H,
    options: {
        title: string;
        description?: string;
        danger?: boolean;
        level?: 2 | 3;
        variant?: "plain" | "card";
        actions?: readonly Html[];
    },
    children: readonly Html[],
    attrs: Parameters<H["section"]>[0] = [],
): Html =>
    h.section(
        [h.Class(`section${options.danger ? " danger" : ""}`), ...attrs],
        [
            h.header(
                [h.Class("section-head")],
                [
                    h.div(
                        [],
                        [
                            (options.level === 3 ? h.h3 : h.h2)([], [options.title]),
                            options.description
                                ? h.p([h.Class("muted")], [options.description])
                                : h.empty,
                        ],
                    ),
                    options.actions?.length
                        ? h.div([h.Class("page-actions")], [...options.actions])
                        : h.empty,
                ],
            ),
            ...(options.variant === "card"
                ? [h.div([h.Class("card stack")], [...children])]
                : children),
        ],
    );

export const settingsRow = (
    h: H,
    title: string,
    description: string | undefined,
    control: Html,
): Html =>
    h.div(
        [h.Class("settings-row")],
        [
            h.div(
                [],
                [
                    h.p([h.Class("settings-title")], [title]),
                    description ? h.p([h.Class("muted")], [description]) : h.empty,
                ],
            ),
            h.div([h.Class("settings-control")], [control]),
        ],
    );

export const formFooter = (h: H, children: readonly Html[]): Html =>
    h.div([h.Class("form-foot")], [...children]);

export type MenuItem = { label: string; message: Message; danger?: boolean };

export const rowMenu = (h: H, label: string, items: readonly MenuItem[]): Html => {
    const k = sdk(h);
    return k.menu(
        [k.menu.OnAction((d) => items[Number(d.value)]?.message ?? Message.CompletedNavigate())],
        [
            k.trigger(
                [],
                [
                    h.button(
                        [h.Type("button"), h.Class("btn ghost icon-only"), h.AriaLabel(label)],
                        [icon(h, "more")],
                    ),
                ],
            ),
            k.menuContent(
                [h.Class("menu"), h.Attribute("side", "bottom"), h.Attribute("align", "end")],
                items.flatMap((item, i) => [
                    ...(item.danger && i > 0 ? [k.separator([], [])] : []),
                    k.item(
                        [
                            h.Attribute("value", String(i)),
                            ...(item.danger ? [h.Class("danger")] : []),
                        ],
                        [h.span([], [item.label])],
                    ),
                ]),
            ),
        ],
    );
};

export const listCard = (h: H, label: string, rows: readonly Html[], empty: Html): Html =>
    rows.length === 0
        ? h.div([h.Class("card list-card")], [empty])
        : h.ul([h.Class("card list-card"), h.AriaLabel(label)], [...rows]);

/** The last notice that did not arrive, on whatever should have sent it. */
export const notDelivered = (
    h: H,
    what: string,
    f: { at: number; reason: string },
    /** Null for someone who cannot send a test. */
    test: string | null,
): Html =>
    h.p(
        [h.Class("list-meta problem-text")],
        [
            `${what} on ${dateTime(f.at)}: ${f.reason}.${test === null ? "" : ` Fix it, then choose ${test}.`}`,
        ],
    );

export const testResult = (
    h: H,
    result: string | undefined,
    sent: string,
    failed = "Test failed: ",
): Html =>
    h.p(
        [
            h.Class(`list-meta ${result === "ok" ? "ok-text" : "problem-text"}`),
            h.AriaLive("polite"),
        ],
        [result === undefined ? "" : result === "ok" ? sent : failed + result],
    );

export const listRow = (
    h: H,
    key: string,
    row: {
        id?: string;
        title: string | Html;
        start?: Html;
        meta?: readonly Html[];
        end?: readonly Html[];
    },
): Html =>
    h.keyed("li")(
        key,
        [h.Class("list-row"), ...(row.id ? [h.Id(row.id)] : [])],
        [
            row.start ?? h.empty,
            h.div(
                [h.Class("list-main")],
                [h.div([h.Class("list-title")], [row.title]), ...(row.meta ?? [])],
            ),
            h.div([h.Class("list-end")], [...(row.end ?? [])]),
        ],
    );

export const meta = (h: H, text: string | Html, mono = false): Html =>
    h.p([h.Class(`list-meta${mono ? " mono" : ""}`)], [text]);

export const emptyState = (h: H, title: string, description?: string, action?: Html): Html =>
    h.div(
        [h.Class("empty")],
        [
            h.p([h.Class("empty-title")], [title]),
            description ? h.p([h.Class("muted")], [description]) : h.empty,
            action ?? h.empty,
        ],
    );

export const kpiStrip = (h: H, cells: readonly Html[]): Html => h.dl([h.Class("kpis")], [...cells]);

export type Column = { header: string; align?: "right"; className?: string };

export const dataTable = (
    h: H,
    label: string,
    columns: readonly Column[],
    rows: readonly { key: string; cells: readonly Html[]; className?: string }[],
): Html =>
    h.div(
        [h.Class("table-wrap")],
        [
            h.table(
                [h.Class("data-table"), h.AriaLabel(label)],
                [
                    h.thead(
                        [],
                        [
                            h.tr(
                                [],
                                columns.map((c) =>
                                    h.th(
                                        [
                                            h.Scope("col"),
                                            h.Class(
                                                `${c.align === "right" ? "right " : ""}${c.className ?? ""}`,
                                            ),
                                        ],
                                        [c.header],
                                    ),
                                ),
                            ),
                        ],
                    ),
                    h.tbody(
                        [],
                        rows.map((r) =>
                            h.keyed("tr")(
                                r.key,
                                [h.Class(r.className ?? "")],
                                r.cells.map((cell, i) =>
                                    h.td(
                                        [
                                            h.DataAttribute("label", columns[i]?.header ?? ""),
                                            h.Class(
                                                `${columns[i]?.align === "right" ? "right " : ""}${columns[i]?.className ?? ""}`,
                                            ),
                                        ],
                                        [cell],
                                    ),
                                ),
                            ),
                        ),
                    ),
                ],
            ),
        ],
    );

export const field = (
    h: H,
    label: string,
    control: Html,
    options: { hint?: string; error?: string; wide?: boolean; group?: boolean } = {},
): Html =>
    // A popup control gets a div: a <label> would forward every click on an item back to its trigger.
    (options.group ? h.div : h.label)(
        [h.Class(`field${options.wide ? " wide" : ""}`)],
        [
            h.span([h.Class("label")], [label]),
            control,
            options.error
                ? h.small([h.Class("hint error"), h.Role("alert")], [options.error])
                : options.hint
                  ? h.small([h.Class("hint")], [options.hint])
                  : h.empty,
        ],
    );

export const button = (
    h: H,
    label: string,
    message: Message,
    options: {
        variant?: "primary" | "secondary" | "ghost" | "danger";
        busy?: boolean;
        disabled?: boolean;
        aria?: string;
    } = {},
): Html =>
    h.button(
        [
            h.Type("button"),
            h.Class(`btn ${options.variant ?? "secondary"}`),
            h.OnClick(message),
            h.Disabled(options.busy === true || options.disabled === true),
            ...(options.aria ? [h.AriaLabel(options.aria)] : []),
            ...(options.busy ? [h.AriaBusy(true)] : []),
        ],
        [options.busy ? `${label}…` : label],
    );

export const submitButton = (h: H, label: string, busy: boolean, variant = "primary"): Html =>
    h.button(
        [h.Type("submit"), h.Class(`btn ${variant}`), h.Disabled(busy), h.AriaBusy(busy)],
        [busy ? "Working…" : label],
    );

export const problem = (h: H, model: Model, scope: string): Html => {
    const text = model.errors[scope];
    return text === undefined ? h.empty : h.p([h.Class("problem"), h.Role("alert")], [text]);
};

export const saved = (h: H, model: Model, scope: string): Html => {
    const text = model.done[scope];
    return text === undefined ? h.empty : h.p([h.Class("done"), h.Role("status")], [text]);
};

export const isBusy = (model: Model, scope: string) => model.busy.includes(scope);

export const textField = (
    h: H,
    model: Model,
    options: {
        key: string;
        label: string;
        type?: string;
        placeholder?: string;
        hint?: string;
        required?: boolean;
        autocomplete?: string;
        wide?: boolean;
        mono?: boolean;
        readonly?: boolean;
        fallback?: string;
    },
): Html =>
    field(
        h,
        options.label,
        h.input([
            h.Type(options.type ?? "text"),
            h.Value(model.fields[options.key] ?? options.fallback ?? ""),
            h.Class(options.mono ? "mono" : ""),
            h.Readonly(options.readonly === true),
            h.Required(options.required === true),
            ...(options.placeholder ? [h.Placeholder(options.placeholder)] : []),
            ...(options.autocomplete ? [h.Autocomplete(options.autocomplete)] : []),
            h.OnInput((value) => Message.UpdatedField({ key: options.key, value })),
        ]),
        options,
    );

export const selectField = (
    h: H,
    model: Model,
    options: {
        key: string;
        label: string;
        choices: readonly (readonly [string, string])[];
        fallback: string;
        wide?: boolean;
        hint?: string;
    },
): Html => {
    const current = model.fields[options.key] || options.fallback;
    return field(
        h,
        options.label,
        choice(h, {
            label: options.label,
            value: current,
            choices: options.choices,
            onChange: (value) => Message.UpdatedField({ key: options.key, value }),
        }),
        { ...options, group: true },
    );
};

export const choice = (
    h: H,
    o: {
        label: string;
        value: string;
        choices: readonly (readonly [string, string])[];
        onChange: (value: string) => Message;
        disabled?: boolean;
    },
): Html => {
    const k = sdk(h);
    return k.select(
        [
            h.Class("select"),
            k.select.Value(o.value),
            k.select.OnValuechange((d) => o.onChange(d.value ?? o.value)),
        ],
        [
            k.selectTrigger(
                [],
                [
                    h.button(
                        [
                            h.Type("button"),
                            h.Class("select-trigger"),
                            h.AriaLabel(o.label),
                            h.Disabled(o.disabled === true),
                        ],
                        [k.selectValue([], []), icon(h, "chevrons")],
                    ),
                ],
            ),
            k.selectContent(
                [h.Class("select-content")],
                o.choices.map(([value, text]) =>
                    k.selectItem(
                        [h.Attribute("value", value)],
                        [h.span([], [text]), k.selectItemIndicator([], [icon(h, "check")])],
                    ),
                ),
            ),
        ],
    );
};

export const rowInput = (
    h: H,
    model: Model,
    key: string,
    fallback: string,
    label: string,
    extra: Parameters<H["input"]>[0] = [],
): Html =>
    h.input([
        h.Value(model.fields[key] ?? fallback),
        h.AriaLabel(label),
        h.OnInput((value) => Message.UpdatedField({ key, value })),
        ...extra,
    ]);

export const rowSelect = (
    h: H,
    model: Model,
    key: string,
    fallback: string,
    label: string,
    choices: readonly (readonly [string, string])[],
): Html => {
    return choice(h, {
        label,
        value: model.fields[key] || fallback,
        choices,
        onChange: (value) => Message.UpdatedField({ key, value }),
    });
};

export const textArea = (
    h: H,
    model: Model,
    key: string,
    label: string,
    placeholder = "",
    options: { hint?: string; mono?: boolean; rows?: number; fallback?: string } = {},
): Html =>
    field(
        h,
        label,
        h.textarea([
            h.Rows(options.rows ?? 3),
            h.Class(options.mono ? "mono" : ""),
            h.Value(model.fields[key] ?? options.fallback ?? ""),
            h.Placeholder(placeholder),
            h.OnInput((value) => Message.UpdatedField({ key, value })),
        ]),
        { hint: options.hint, wide: true },
    );

export const checks = (
    h: H,
    model: Model,
    key: string,
    legend: string,
    items: readonly { value: string; label: string }[],
    empty: string,
): Html => {
    const chosen = model.picks[key] ?? [];
    return h.fieldset(
        [h.Class("checks")],
        [
            h.legend([], [legend]),
            items.length === 0
                ? h.p([h.Class("muted small")], [empty])
                : h.div(
                      [h.Class("check-grid")],
                      items.map((item) =>
                          h.label(
                              [h.Class("check")],
                              [
                                  h.input([
                                      h.Type("checkbox"),
                                      h.Checked(chosen.includes(item.value)),
                                      h.OnChange(() =>
                                          Message.ToggledPick({ key, value: item.value }),
                                      ),
                                  ]),
                                  h.span([], [item.label]),
                              ],
                          ),
                      ),
                  ),
        ],
    );
};

export const heartbeatBar = (h: H, m: MonitorView, slots = 50): Html => {
    const beats = m.heartbeats.slice(-slots);
    const maint = beats.filter((b) => b.maintenance).length;
    const up = beats.filter((b) => !b.maintenance && b.ok).length;
    const down = beats.length - maint - up;
    const empty = Math.max(0, slots - beats.length);
    return h.div(
        [
            h.Class("beats"),
            h.Role("img"),
            h.AriaLabel(
                beats.length === 0
                    ? "No checks yet"
                    : `Last ${beats.length} checks: ${up} up, ${down} down${maint ? `, ${maint} in maintenance` : ""}`,
            ),
        ],
        [
            ...Array.from({ length: empty }, () => tick(h, "none")),
            ...beats.map((b) =>
                tick(
                    h,
                    b.maintenance ? "maint" : b.ok ? "up" : "down",
                    `${new Date(b.at).toLocaleTimeString()} · ${b.maintenance ? "maintenance" : MONITOR_KINDS[m.type].source === "alerts" ? (b.ok ? "no alerts" : "alerts firing") : b.ok ? `${b.latencyMs} ms` : "failed"}`,
                ),
            ),
        ],
    );
};

const DAY_KIND: Record<string, Kind> = { up: "up", warn: "warn", down: "down" };
const DAY_WORD: Record<Kind, string> = {
    up: "operational",
    warn: "degraded",
    down: "outage",
    maint: "maintenance",
    none: "no data",
};

export const dayBars = (
    h: H,
    days: readonly { day: string; uptime: number | null }[],
    flat = false,
): Html => {
    const kinds = days.map((d): Kind => DAY_KIND[dayTone(d.uptime)] ?? "none");
    const count = (kind: Kind) => kinds.filter((k) => k === kind).length;
    return h.div(
        [
            h.Class("days"),
            h.Role("img"),
            h.AriaLabel(
                `Daily uptime for the last ${days.length} days: ${count("up")} operational, ${count("warn")} degraded, ${count("down")} with an outage, ${count("none")} without data`,
            ),
        ],
        days.map((d, i) =>
            dayCell(
                h,
                kinds[i]!,
                `${d.day}: ${DAY_WORD[kinds[i]!]}${d.uptime === null ? "" : `, ${formatPct(d.uptime)}`}`,
                flat,
            ),
        ),
    );
};

export const responseChart = (
    h: H,
    series: readonly ChartPoint[],
    now: number,
    fields: Model["fields"] = {},
    key = "chart",
): Html => {
    const seen = series.flatMap((p) => (p.latencyMs === null ? [] : [p.latencyMs]));
    if (series.length === 0)
        return h.p([h.Class("muted small")], ["No checks in the last 24 hours."]);
    const g = chartGeometry(series, now);
    const summary = [
        seen.length
            ? `Fastest ${formatMs(Math.min(...seen))}, slowest ${formatMs(Math.max(...seen))}.`
            : "",
        g.downs.length ? "Red marks failed checks." : "",
    ]
        .filter(Boolean)
        .join(" ");
    // The sample the keyboard is on, kept by its time: a refresh moves every sample a little.
    const picked = Number(fields[key] ?? Infinity);
    const distance = (i: number) => Math.abs(series[i]!.t - picked);
    const at = Number.isFinite(picked)
        ? series.reduce((best, _, i) => (distance(i) < distance(best) ? i : best), 0)
        : series.length - 1;
    return h.figure(
        [h.Class("chart")],
        [
            // A range input is one tab stop with arrows, Home, End and a spoken value.
            h.input([
                h.Type("range"),
                h.Class("chart-keys"),
                h.Min("0"),
                h.Max(String(series.length - 1)),
                h.Value(String(at)),
                h.AriaLabel("Response time, sample by sample"),
                h.Attribute("aria-valuetext", spoken(series[at]!)),
                h.OnInput((i) =>
                    Message.UpdatedField({ key, value: String(series[Number(i)]?.t ?? "") }),
                ),
            ]),
            h.div(
                [
                    h.Class("chart-plot"),
                    h.Role("img"),
                    h.AriaLabel(`Response time over the last 24 hours. ${summary}`),
                ],
                [
                    ...g.yTicks.map((t) =>
                        h.span(
                            [h.Class("chart-y"), h.Style({ top: `${t.y}%` })],
                            [h.span([], [t.label])],
                        ),
                    ),
                    ...g.xTicks.map((t) =>
                        h.span([h.Class("chart-x"), h.Style({ left: `${t.x}%` })], [t.label]),
                    ),
                    // Without points the polygon is not valid CSS, and the fill would cover the whole plot.
                    g.area
                        ? h.div(
                              [
                                  h.Class("chart-area"),
                                  h.Style({ "clip-path": `polygon(${g.area})` }),
                              ],
                              [],
                          )
                        : h.empty,
                    ...g.downs.map((d) =>
                        h.span(
                            [
                                h.Class("chart-down"),
                                h.Style({ left: `${d.left}%`, width: `${d.width}%` }),
                            ],
                            [],
                        ),
                    ),
                    h.svg(
                        [h.ViewBox("0 0 100 100"), h.PreserveAspectRatio("none")],
                        [h.path([h.D(g.line), h.Class("line")], [])],
                    ),
                    ...g.columns.map((c, i) => chartColumn(h, c, i === at)),
                ],
            ),
            h.figcaption([h.Class("muted small")], [summary]),
        ],
    );
};

const reading = ({ latencyMs, down, t }: ChartPoint): [string, string] => [
    latencyMs !== null ? formatMs(latencyMs) : down ? "Down" : "Failed",
    `${clockTime(t)}${down && latencyMs !== null ? ", some checks failed" : ""}`,
];

/** For a screen reader. */
const spoken = (point: ChartPoint): string => {
    const [value, when] = reading(point);
    return [when, value, ...timingWords(point.timing)].join(", ");
};

const chartColumn = (h: H, c: ChartGeometry["columns"][number], picked: boolean): Html => {
    const [value, when] = reading(c.point);
    const at = `${((c.x - c.left) / (c.width || 1)) * 100}%`;
    return h.div(
        [
            h.Class(`chart-col${picked ? " at" : ""}`),
            h.Style({ left: `${c.left}%`, width: `${c.width}%` }),
        ],
        [
            h.span([h.Class("chart-cross"), h.Style({ left: at })], []),
            c.y === null
                ? h.empty
                : h.span([h.Class("chart-dot"), h.Style({ left: at, top: `${c.y}%` })], []),
            h.span(
                [h.Class(`chart-tip${c.x > 50 ? " flip" : ""}`), h.Style({ left: at })],
                [h.strong([], [value]), h.span([], [when]), ...tipTiming(h, c.point.timing)],
            ),
        ],
    );
};

export const stat = (h: H, label: string, value: string, note?: string): Html =>
    h.div(
        [h.Class("stat")],
        [
            h.dt([], [label]),
            h.dd([], [value]),
            note ? h.small([h.Class("muted")], [note]) : h.empty,
        ],
    );

export { formatMs, formatPct };
