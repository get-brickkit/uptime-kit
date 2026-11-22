import type { Html, HtmlBuilder } from "foldkit/html";
import { chartGeometry, dayTone, formatMs, formatPct, type Status, type Tone } from "../domain";
import { Message, type Model } from "../model";
import type { MonitorView } from "../schemas";
import { areaFill, dayCell, outageFill, tick, type Kind } from "./dither";
import { icon } from "./icons";
import { sdk } from "./sdk";

export type H = HtmlBuilder<Message>;

/** A coloured dot, hidden from assistive tech: the word beside it carries the meaning. */
export const dot = (h: H, tone: Tone): Html =>
    h.span([h.Class(`dot tone-${tone}`), h.AriaHidden(true)], []);

/** A tinted status pill: a dot and a mono word, so colour is never the only signal. */
export const pill = (h: H, tone: Tone | "neutral", label: string): Html =>
    h.span(
        [h.Class(`badge tone-${tone === "neutral" ? "idle" : tone}`)],
        [tone === "neutral" ? h.empty : dot(h, tone), h.span([], [label])],
    );

/** A monitor's status as a pill. */
export const badge = (h: H, status: Status): Html => pill(h, status.tone, status.label);

export const link = (h: H, href: string, label: string | Html, className = ""): Html =>
    h.a([h.Href(href), h.Class(className)], [label]);

/** The top of a screen: a title, one line of what it is for, and its actions on the right. */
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

/**
 * A titled block. Plain by default: a title, a note and its content, with no border. `variant: "card"`
 * puts the content on a card, for tables, lists and charts, or a form on a page with no other surface.
 * `actions` sit at the right of the title.
 */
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

/** A setting: what it is and what it does on the left, its control on the right. Rows divide by faint rules. */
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

/** The action row at the bottom of a form, at its right. */
export const formFooter = (h: H, children: readonly Html[]): Html =>
    h.div([h.Class("form-foot")], [...children]);

export type MenuItem = { label: string; message: Message; danger?: boolean };

/** The "…" button at the end of a row: its actions in a menu, so no row carries a button of its own. */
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

/** Records in one card, a 48px row each, divided by faint rules. With none, the empty state takes the card. */
export const listCard = (h: H, label: string, rows: readonly Html[], empty: Html): Html =>
    rows.length === 0
        ? h.div([h.Class("card list-card")], [empty])
        : h.ul([h.Class("card list-card"), h.AriaLabel(label)], [...rows]);

/** One record: a title and meta lines on the left, a pill and a row menu at the right. */
export const listRow = (
    h: H,
    key: string,
    row: { title: string | Html; start?: Html; meta?: readonly Html[]; end?: readonly Html[] },
): Html =>
    h.keyed("li")(
        key,
        [h.Class("list-row")],
        [
            row.start ?? h.empty,
            h.div(
                [h.Class("list-main")],
                [h.div([h.Class("list-title")], [row.title]), ...(row.meta ?? [])],
            ),
            h.div([h.Class("list-end")], [...(row.end ?? [])]),
        ],
    );

/** A meta line under a row's title: 13px muted, or 12px mono for an address. */
export const meta = (h: H, text: string | Html, mono = false): Html =>
    h.p([h.Class(`list-meta${mono ? " mono" : ""}`)], [text]);

/** Nothing here yet: a dithered sphere, what is missing, what to do, and an optional action. */
export const emptyState = (h: H, title: string, description?: string, action?: Html): Html =>
    h.div(
        [h.Class("empty")],
        [
            h.p([h.Class("empty-title")], [title]),
            description ? h.p([h.Class("muted")], [description]) : h.empty,
            action ?? h.empty,
        ],
    );

/** One long card of headline figures, divided into cells by faint rules. Cells are `stat`s. */
export const kpiStrip = (h: H, cells: readonly Html[]): Html => h.dl([h.Class("kpis")], [...cells]);

export type Column = { header: string; align?: "right"; className?: string };

/**
 * A table with mono headers and faint dividers. On a narrow container (a phone, the split
 * view) each row stacks into a block and every cell shows its column's name.
 */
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

/** A label above one control, with an optional hint under it. */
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

/** The confirmation a write left for its scope, if any. */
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
        /** What the input shows until the visitor types: the saved value being edited. */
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

/** A select built on UI SDK's `ui-select`, styled like our other controls. */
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

/** A bare input for a settings row, which carries the label: the value is the field's, or `fallback`. */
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

/** A bare select for a settings row. */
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

/** A group of checkboxes whose chosen values live in `model.picks[key]`. */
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

/** The last checks as dithered ticks: up, down and maintenance each have their own texture. A text summary stands in for them for a screen reader. */
export const heartbeatBar = (h: H, m: MonitorView, slots = 50): Html => {
    const beats = m.heartbeats;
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
                    `${new Date(b.at).toLocaleTimeString()} · ${b.maintenance ? "maintenance" : b.ok ? `${b.latencyMs} ms` : "failed"}`,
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

/** Daily uptime as one dithered cell per day, oldest first. Operational, degraded, outage and no data each have their own texture. */
export const dayBars = (h: H, days: readonly { day: string; uptime: number | null }[]): Html => {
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
            ),
        ),
    );
};

/** The 24 hour response-time chart, drawn from the series by hand in SVG. */
export const responseChart = (
    h: H,
    series: readonly { t: number; latencyMs: number | null; down: boolean }[],
    now: number,
): Html => {
    const seen = series.flatMap((p) => (p.latencyMs === null ? [] : [p.latencyMs]));
    const px = (n: number) => String(n);
    // Drawn twice, at 640 and at 360 units wide, so each shows at about its own size: a phone
    // gets the narrow one and its axis labels stay readable. CSS shows one of them.
    const plot = (width: number, uid: string, cls: string): Html => {
        const g = chartGeometry(series, now, width);
        const hasData = g.line !== "";
        return h.svg(
            [
                h.ViewBox(`0 0 ${g.width} ${g.height}`),
                h.Role("img"),
                h.AriaLabel(
                    hasData
                        ? `Response time over the last 24 hours, up to ${g.max} milliseconds`
                        : "No response time data for the last 24 hours",
                ),
                h.Class(`chart-svg ${cls}`),
            ],
            [
                ...g.yTicks.flatMap((t) => [
                    h.line(
                        [
                            h.X1("46"),
                            h.X2(px(g.width - 10)),
                            h.Y1(px(t.y)),
                            h.Y2(px(t.y)),
                            h.Class("grid"),
                        ],
                        [],
                    ),
                    h.text(
                        [h.X("40"), h.Y(px(t.y + 3)), h.TextAnchor("end"), h.Class("axis")],
                        [t.label],
                    ),
                ]),
                ...g.xTicks.map((t) =>
                    h.text(
                        [
                            h.X(px(t.x)),
                            h.Y(px(g.height - 6)),
                            h.TextAnchor("middle"),
                            h.Class("axis"),
                        ],
                        [t.label],
                    ),
                ),
                h.defs([], [outageFill(h, `${uid}-out`, 3)]),
                ...g.downs.map((x) =>
                    h.rect(
                        [
                            h.X(px(x - 3)),
                            h.Y("10"),
                            h.Width("6"),
                            h.Height(px(g.height - 32)),
                            h.Fill(`url(#${uid}-out)`),
                        ],
                        [],
                    ),
                ),
                ...(hasData
                    ? areaFill(h, uid, g.area, { width: g.width, height: g.height }, 3, [44, 14])
                    : []),
                hasData ? h.path([h.D(g.line), h.Class("line")], []) : h.empty,
            ],
        );
    };
    const downs = chartGeometry(series, now).downs.length;
    return h.figure(
        [h.Class("chart")],
        [
            h.div([h.Class("chart-frame")], [plot(640, "rt", "wide"), plot(360, "rt-n", "narrow")]),
            h.figcaption(
                [h.Class("muted small")],
                [
                    `Milliseconds, last 24 hours.${seen.length ? ` Fastest ${Math.min(...seen)} ms, slowest ${Math.max(...seen)} ms.` : ""}${downs ? ` ${downs === 1 ? "One outage sample is" : `${downs} outage samples are`} marked by a hatched red bar.` : ""}`,
                ],
            ),
        ],
    );
};

/** A figure with a label. The number is tabular, so a column of them lines up. */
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
