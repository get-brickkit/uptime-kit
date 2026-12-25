/**
 * The parts a status page is made of. Which of them a page uses, and how, is its theme
 * (web/shared/designs.ts); web/themes.css styles each choice.
 */
import type { Html } from "foldkit/html";
import type { Look, Design } from "../shared/designs";
import { OVERALL, certNote, formatPct, type Tone } from "../domain";
import type { PublicPage } from "../schemas";
import { dayBars, dot, type H } from "./ui";

type Monitor = PublicPage["groups"][number]["monitors"][number];

const STATE_LABEL: Record<string, [Tone, string]> = {
    up: ["up", "Operational"],
    down: ["down", "Outage"],
    pending: ["idle", "Waiting"],
    unchecked: ["warn", "Not checked"],
    paused: ["idle", "Paused"],
    unknown: ["idle", "No data"],
    maintenance: ["maintenance", "Maintenance"],
};

export const stateOf = (state: string): [Tone, string] => STATE_LABEL[state] ?? ["idle", state];

export const monitorsOf = (page: PublicPage): readonly Monitor[] =>
    page.groups.flatMap((g) => g.monitors);

// Each state has its own shape, so a state never rests on its colour.
const MARKS: Record<Tone, { shape: string; glyph?: string }> = {
    up: {
        shape: "M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0z",
        glyph: "M4.5 8.3l2.3 2.3 4.7-4.9",
    },
    warn: {
        shape: "M6.7 1.2a1.5 1.5 0 0 1 2.6 0l6.5 11.6a1.5 1.5 0 0 1-1.3 2.2H1.500a1.500 1.500 0 0 1-1.300-2.200z",
        glyph: "M8 5.500v3.800M8 11.900v.100",
    },
    down: {
        shape: "M4.700 0h6.600L16 4.700v6.600L11.300 16H4.700L0 11.300V4.700z",
        glyph: "M5.200 5.200l5.600 5.600M10.800 5.200l-5.600 5.600",
    },
    maintenance: {
        shape: "M3 0h10a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H3a3 3 0 0 1-3-3V3a3 3 0 0 1 3-3z",
        glyph: "M4.500 8h7",
    },
    idle: { shape: "M8 1.500a6.500 6.500 0 1 1 0 13a6.500 6.500 0 0 1 0-13z" },
};

export const mark = (h: H, tone: Tone): Html =>
    h.svg(
        [h.ViewBox("0 0 16 16"), h.Class(`pub-mark tone-${tone}`), h.AriaHidden(true)],
        [
            h.path(
                [
                    h.D(MARKS[tone].shape),
                    h.Class(MARKS[tone].glyph ? "pub-mark-shape" : "pub-mark-ring"),
                ],
                [],
            ),
            ...(MARKS[tone].glyph
                ? [h.path([h.D(MARKS[tone].glyph!), h.Class("pub-mark-glyph")], [])]
                : []),
        ],
    );

const names = (list: readonly string[]) =>
    list.length <= 3
        ? list.join(", ")
        : `${list.slice(0, 3).join(", ")} and ${list.length - 3} more`;

/** One plain sentence about the page as it is now. */
export const sentence = (page: PublicPage): string => {
    const all = monitorsOf(page);
    const down = all.filter((m) => m.state === "down").map((m) => m.name);
    if (all.length === 0) return "No services are listed here yet.";
    if (page.overall === "operational") return "We are not aware of any problems.";
    if (page.overall === "maintenance") return "Planned work is under way.";
    if (page.overall === "outage")
        return all.length === 1 ? `${down[0]} is down.` : "Every service is down.";
    if (page.overall === "degraded")
        return `${down.length} of ${all.length} services ${down.length === 1 ? "is" : "are"} down: ${names(down)}.`;
    if (page.overall === "unchecked" || page.overall === "nodata") {
        const nodata = page.overall === "nodata";
        const lost = all
            .filter((m) => m.state === (nodata ? "unknown" : "unchecked"))
            .map((m) => m.name);
        const what = nodata
            ? `${lost.length === 1 ? "has" : "have"} no data`
            : `${lost.length === 1 ? "is" : "are"} not being checked`;
        return `${lost.length} of ${all.length} services ${what} right now: ${names(lost)}.`;
    }
    return all.every((m) => m.state === "paused")
        ? "Checks are paused."
        : "No checks have run yet.";
};

const HERO: Record<string, string> = {
    operational: "Everything is up and running",
    degraded: "Some things are not working",
    outage: "Nothing is working right now",
    maintenance: "Planned maintenance is under way",
    unchecked: "Some things are not being checked",
    nodata: "There is no data for some things",
    unknown: "Nothing to report yet",
};

/** The average of every service, day by day, for the one chart over the whole page. */
export const combinedDays = (monitors: readonly Monitor[], count: number) => {
    const byDay = new Map<string, number[]>();
    for (const m of monitors)
        for (const d of m.days.slice(-count)) {
            const seen = byDay.get(d.day) ?? [];
            if (d.uptime !== null) seen.push(d.uptime);
            byDay.set(d.day, seen);
        }
    return [...byDay].map(([day, list]) => ({
        day,
        uptime: list.length ? list.reduce((a, b) => a + b, 0) / list.length : null,
    }));
};

const average = (list: readonly (number | null)[]) => {
    const seen = list.filter((v): v is number => v !== null);
    return seen.length ? seen.reduce((a, b) => a + b, 0) / seen.length : null;
};

const uptimeOf = (m: Monitor, design: Design) => (design.days === 30 ? m.uptime30d : m.uptime90d);

export const summary = (h: H, page: PublicPage, look: Look): Html => {
    const overall = OVERALL[page.overall] ?? OVERALL.unknown!;
    const live = [h.Class(`pub-summary tone-${overall.tone}`), h.AriaLive("polite")];
    const calm = page.overall === "operational";
    switch (look.design.summary) {
        case "strip":
            return h.section(
                [h.Class(`pub-banner tone-${overall.tone}`), h.AriaLive("polite")],
                [dot(h, overall.tone), h.strong([], [overall.text])],
            );
        case "card":
            return h.section(live, [
                h.div(
                    [h.Class("pub-summary-head")],
                    [mark(h, overall.tone), h.strong([], [overall.text])],
                ),
                h.p([], [sentence(page)]),
            ]);
        case "hero":
            return h.section(live, [
                mark(h, overall.tone),
                h.h2([], [HERO[page.overall] ?? HERO.unknown!]),
                calm ? h.empty : h.p([], [sentence(page)]),
            ]);
        case "soft":
            return h.section(live, [
                mark(h, overall.tone),
                h.div([], [h.strong([], [overall.text]), h.p([], [sentence(page)])]),
            ]);
        case "chart": {
            const all = monitorsOf(page);
            const days = combinedDays(all, look.design.days);
            const uptime = average(all.map((m) => uptimeOf(m, look.design)));
            return h.section(live, [
                h.div(
                    [h.Class("pub-summary-head")],
                    [mark(h, overall.tone), h.strong([], [overall.text])],
                ),
                calm ? h.empty : h.p([], [sentence(page)]),
                all.length === 0 || look.hidden
                    ? h.empty
                    : h.div(
                          [h.Class("pub-overall")],
                          [
                              h.p(
                                  [h.Class("small")],
                                  [
                                      h.span([], ["All services"]),
                                      h.span(
                                          [],
                                          [
                                              `${formatPct(uptime)} average uptime, ${days.length} days`,
                                          ],
                                      ),
                                  ],
                              ),
                              dayBars(h, days, true),
                              h.p(
                                  [h.Class("small muted")],
                                  [h.span([], [`${days.length} days ago`]), h.span([], ["Today"])],
                              ),
                          ],
                      ),
            ]);
        }
        default:
            return h.section(live, [
                mark(h, overall.tone),
                h.strong([], [overall.text]),
                calm ? h.empty : h.span([h.Class("pub-summary-note")], [sentence(page)]),
            ]);
    }
};

/** The row the Signal theme draws: the state as a badge, then the bars. */
const card = (h: H, m: Monitor, look: Look): Html => {
    const [tone, label] = stateOf(m.state);
    const shown = look.history !== "none";
    return h.li(
        [h.Class("pub-monitor")],
        [
            h.div(
                [h.Class("pub-monitor-head")],
                [
                    h.strong([], [m.name]),
                    h.span(
                        [h.Class(`badge pub-state tone-${tone}`)],
                        [dot(h, tone), h.span([], [label])],
                    ),
                ],
            ),
            shown ? dayBars(h, m.days) : h.empty,
            m.certDaysLeft === null
                ? h.empty
                : h.span([h.Class("muted small")], [certNote(m.certDaysLeft) ?? ""]),
            h.div(
                [h.Class("pub-monitor-foot muted small")],
                [
                    shown ? h.span([], ["90 days ago"]) : h.empty,
                    h.strong([h.Class("mono")], [`${formatPct(m.uptime90d)} uptime`]),
                    shown ? h.span([], ["Today"]) : h.empty,
                ],
            ),
        ],
    );
};

interface Row {
    /** Where the state's shape sits. */
    mark: "start" | "end" | "none";
    /** Where the uptime figure sits. */
    uptime: "end" | "name" | "foot" | "under" | "none";
    /** Say the state in words for every service, not only for one that is not up. */
    word: boolean;
    /** Put the word on its own line under the name. */
    under?: boolean;
    /** Date the two ends of the bars. */
    ends?: boolean;
}

const ROWS: Record<Exclude<Design["list"], "cards">, Row> = {
    card: { mark: "start", uptime: "end", word: false },
    grid: { mark: "end", uptime: "foot", word: false, ends: true },
    tiles: { mark: "start", uptime: "under", word: true, under: true },
    hairlines: { mark: "none", uptime: "foot", word: true, ends: true },
    words: { mark: "end", uptime: "none", word: true, under: true },
    dense: { mark: "start", uptime: "none", word: false },
    blocks: { mark: "none", uptime: "name", word: true, ends: true },
    split: { mark: "start", uptime: "foot", word: true, ends: true },
};

const row = (h: H, m: Monitor, look: Look): Html => {
    if (look.design.list === "cards") return card(h, m, look);
    const spec = ROWS[look.design.list];
    const [tone, label] = stateOf(m.state);
    const shown = look.history !== "none";
    const days = m.days.slice(-look.design.days);
    const value = uptimeOf(m, look.design);
    const uptime = value === null ? "No data" : `${formatPct(value)} uptime`;
    const said = spec.word || m.state !== "up";
    const word = said
        ? h.span([h.Class(`pub-word tone-${tone}`)], [label])
        : h.span([h.Class("sr-only")], [label]);
    const note = certNote(m.certDaysLeft);
    return h.li(
        [h.Class(`pub-monitor is-${tone}`)],
        [
            h.div(
                [h.Class("pub-monitor-head")],
                [
                    spec.mark === "start" ? mark(h, tone) : h.empty,
                    h.strong([h.Class("pub-name")], [m.name]),
                    spec.uptime === "name" ? h.span([h.Class("pub-uptime")], [uptime]) : h.empty,
                    h.span(
                        [h.Class("pub-end")],
                        [
                            spec.under ? h.empty : word,
                            // Without bars there is no line under them to say it on.
                            spec.uptime === "end" || (spec.uptime === "foot" && !shown)
                                ? h.span([h.Class("pub-uptime muted")], [uptime])
                                : h.empty,
                            spec.mark === "end" ? mark(h, tone) : h.empty,
                        ],
                    ),
                ],
            ),
            spec.under
                ? h.p(
                      [h.Class("pub-under small")],
                      [
                          word,
                          spec.uptime === "under" ? h.span([h.Class("muted")], [uptime]) : h.empty,
                      ],
                  )
                : h.empty,
            shown ? dayBars(h, days, true) : h.empty,
            note ? h.span([h.Class("muted small")], [note]) : h.empty,
            shown && spec.ends
                ? h.div(
                      [h.Class("pub-monitor-foot muted small")],
                      [
                          h.span([], [`${days.length} days ago`]),
                          spec.uptime === "foot" ? h.span([], [uptime]) : h.empty,
                          h.span([], ["Today"]),
                      ],
                  )
                : h.empty,
        ],
    );
};

const list = (h: H, monitors: readonly Monitor[], look: Look): Html =>
    h.ul(
        [h.Class("pub-list")],
        monitors.map((m) => row(h, m, look)),
    );

export const services = (h: H, page: PublicPage, look: Look): Html[] => {
    // The summary already says that there are none.
    if (look.design.list !== "cards" && monitorsOf(page).length === 0) return [];
    if (look.design.list === "card")
        return [
            h.section(
                [h.Class("pub-section pub-group")],
                [
                    h.div(
                        [h.Class("pub-group-head")],
                        [
                            h.h2([], ["System status"]),
                            look.history === "none"
                                ? h.empty
                                : h.span(
                                      [h.Class("muted small")],
                                      [`Last ${look.design.days} days`],
                                  ),
                        ],
                    ),
                    h.div(
                        [h.Class("pub-onecard")],
                        page.groups.flatMap((g) => [h.h3([], [g.name]), list(h, g.monitors, look)]),
                    ),
                ],
            ),
        ];
    return page.groups.map((g) =>
        h.section(
            [h.Class("pub-section pub-group")],
            [h.h2([], [g.name]), list(h, g.monitors, look)],
        ),
    );
};
