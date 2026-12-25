import { Option } from "effect";
import type { Html } from "foldkit/html";
import { Message, type Model } from "../model";
import { activeIndex, canSearch, results, SHORTCUT } from "../search";
import { SearchMessage } from "../search-model";
import { icon } from "./icons";
import { sdk } from "./sdk";
import { dot, type H } from "./ui";

const send = (message: SearchMessage) => Message.GotSearch({ message });

export const searchButton = (h: H): Html =>
    h.button(
        [
            h.Type("button"),
            h.Class("search-open"),
            h.AriaLabel(`Search (${SHORTCUT})`),
            h.OnClick(send(SearchMessage.Opened())),
        ],
        [
            icon(h, "search"),
            h.span([h.Class("search-open-text")], ["Search"]),
            h.kbd([h.AriaHidden(true)], [SHORTCUT]),
        ],
    );

const PROMPT = {
    check: "Check which monitor?",
    pause: "Pause which monitor?",
    resume: "Resume which monitor?",
} as const;

const panel = (h: H, model: Model): readonly Html[] => {
    const k = sdk(h);
    const { rows, total } = results(model);
    const active = activeIndex(rows, model.search.active);
    const prompt = model.search.mode ? PROMPT[model.search.mode] : "Search monitors and pages";
    const waiting = model.monitorsLoaded
        ? null
        : model.errors.overview
          ? "Could not load your monitors."
          : "Loading your monitors…";
    const count =
        total > rows.length
            ? `${rows.length} of ${total} results shown`
            : `${total} ${total === 1 ? "result" : "results"}`;
    const status =
        total === 0 ? (waiting ?? "No results") : waiting ? `${count}. ${waiting}` : count;
    return [
        k.title([h.Class("vh")], [model.search.mode ? prompt : "Search"]),
        h.div(
            [h.Class("search-head")],
            [
                icon(h, "search"),
                h.input([
                    h.Id("search-input"),
                    h.Type("text"),
                    h.Role("combobox"),
                    h.AriaLabel(prompt),
                    h.Placeholder(prompt),
                    h.Value(model.search.query),
                    h.Autocomplete("off"),
                    h.Spellcheck(false),
                    h.Autofocus(true),
                    h.AriaAutocomplete("list"),
                    h.AriaControls("search-list"),
                    h.AriaExpanded(rows.length > 0),
                    ...(active >= 0 ? [h.AriaActiveDescendant(`search-row-${active}`)] : []),
                    h.OnInput((query) => send(SearchMessage.Typed({ query }))),
                    h.OnKeyDownPreventDefault((key, mods) => {
                        if (mods.altKey || mods.ctrlKey || mods.metaKey || mods.shiftKey)
                            return Option.none();
                        if (key === "Enter")
                            return Option.some(send(SearchMessage.Chose({ id: null })));
                        if (key === "Backspace" && model.search.mode && model.search.query === "")
                            return Option.some(send(SearchMessage.Backed()));
                        const to = (
                            {
                                ArrowUp: "up",
                                ArrowDown: "down",
                                Home: "first",
                                End: "last",
                            } as const
                        )[key as "ArrowUp"];
                        return to ? Option.some(send(SearchMessage.Moved({ to }))) : Option.none();
                    }),
                ]),
                k.close(
                    [],
                    [
                        h.button(
                            [h.Type("button"), h.Class("icon-btn"), h.AriaLabel("Close")],
                            [icon(h, "close")],
                        ),
                    ],
                ),
            ],
        ),
        h.ul(
            [h.Id("search-list"), h.Role("listbox"), h.AriaLabel("Results")],
            rows.map((row, i) =>
                h.keyed("li")(
                    row.id,
                    [
                        h.Id(`search-row-${i}`),
                        h.Role("option"),
                        h.AriaSelected(i === active),
                        h.OnClick(send(SearchMessage.Chose({ id: row.id }))),
                        // A move, not an enter: scrolling under a still pointer must not steal the row.
                        h.OnPointerMove(() =>
                            i === active
                                ? Option.none()
                                : Option.some(send(SearchMessage.Pointed({ id: row.id }))),
                        ),
                    ],
                    [
                        h.span(
                            [h.Class("search-name")],
                            [
                                h.span([], [row.name]),
                                row.detail ? h.small([], [row.detail]) : h.empty,
                            ],
                        ),
                        row.status
                            ? h.span(
                                  [h.Class(`badge tone-${row.status.tone}`)],
                                  [dot(h, row.status.tone), h.span([], [row.status.label])],
                              )
                            : h.span([h.Class("search-kind")], [row.kind]),
                    ],
                ),
            ),
        ),
        total === 0 || waiting
            ? h.p([h.Class("search-none muted")], [waiting ?? "No results"])
            : h.empty,
        h.div([h.Class("vh"), h.Role("status")], [status]),
    ];
};

/** The menu, and the line that says what its last action did. */
export const commandMenu = (h: H, model: Model): Html => {
    if (!canSearch(model)) return h.empty;
    const k = sdk(h);
    const { open, said } = model.search;
    return h.div(
        [],
        [
            k.dialog(
                [
                    k.dialog.Open(open),
                    k.dialog.OnOpenchange((d) =>
                        d.value ? Message.CompletedNavigate() : send(SearchMessage.Closed()),
                    ),
                ],
                [
                    k.backdrop([h.Hidden(true)], []),
                    k.content(
                        [
                            h.Hidden(true),
                            h.Class("dialog command-menu"),
                            h.Attribute("keep-mounted", ""),
                        ],
                        open ? panel(h, model) : [],
                    ),
                ],
            ),
            h.div(
                [h.Class("search-said"), h.Role("status")],
                said
                    ? [
                          h.p(
                              [h.Class(said.failed ? "problem" : "done")],
                              [
                                  h.span([], [said.text]),
                                  h.button(
                                      [
                                          h.Type("button"),
                                          h.Class("icon-btn"),
                                          h.AriaLabel("Dismiss"),
                                          h.OnClick(send(SearchMessage.Dismissed())),
                                      ],
                                      [icon(h, "close")],
                                  ),
                              ],
                          ),
                      ]
                    : [],
            ),
        ],
    );
};
