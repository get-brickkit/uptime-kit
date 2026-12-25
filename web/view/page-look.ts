/** The status page editor's theme picker, look settings and live preview. */
import type { Html } from "foldkit/html";
import { draftOf } from "../forms";
import { Message, type Model } from "../model";
import { previewPage, type Scenario } from "../preview";
import type { StatusPage } from "../schemas";
import {
    DESIGNS,
    DESIGN_IDS,
    brandNotes,
    designOf,
    lookOf,
    type DesignId,
} from "../shared/designs";
import { PreviewFrame } from "./preview-frame";
import { problem, rowInput, rowSelect, settingsRow, type H } from "./ui";

/** A theme drawn small, from the same choices and colours as the page. */
const drawing = (h: H, draft: StatusPage, design: DesignId): Html => {
    const look = lookOf({ ...draft, design });
    const part = (name: string, children: Html[] = []) => h.span([h.Class(name)], children);
    const rows = Array.from({ length: look.design.list === "dense" ? 12 : 4 }, () =>
        part("m-row", [
            part("m-dot"),
            part("m-name"),
            look.history === "none" ? h.empty : part("m-ticks"),
        ]),
    );
    return h.span(
        [
            h.Class("mini skin"),
            h.AriaHidden(true),
            ...Object.entries(look.attributes).map(([name, value]) => h.DataAttribute(name, value)),
            h.Style(look.colors),
        ],
        [
            part("m-head", [part("m-title")]),
            part("m-body", [
                part("m-sum", [part("m-dot"), part("m-name"), part("m-ticks")]),
                part("m-cols", [
                    part("m-list", rows),
                    look.design.events === "aside"
                        ? part("m-aside", [part("m-box"), part("m-box")])
                        : h.empty,
                ]),
            ]),
        ],
    );
};

export const themePicker = (h: H, model: Model, page: StatusPage): Html => {
    const draft = draftOf(page, model.fields);
    const chosen = designOf(draft.design);
    return h.fieldset(
        [h.Class("theme-picker")],
        [
            h.legend([h.Class("settings-title")], ["Theme"]),
            h.p([h.Class("muted small")], [chosen.about]),
            h.div(
                [h.Class("theme-cards")],
                DESIGN_IDS.map((id) =>
                    h.label(
                        [h.Class("theme-card")],
                        [
                            h.input([
                                h.Type("radio"),
                                h.Name("design"),
                                h.Value(id),
                                h.Checked(DESIGNS[id] === chosen),
                                h.OnClick(
                                    Message.UpdatedField({
                                        key: `pageset.${page.id}.design`,
                                        value: id,
                                    }),
                                ),
                            ]),
                            drawing(h, draft, id),
                            h.span([h.Class("theme-name")], [DESIGNS[id].name]),
                        ],
                    ),
                ),
            ),
        ],
    );
};

const YES_NO_UP = [
    ["no", "Green"],
    ["yes", "Brand colour"],
] as const;
const CORNER_CHOICES = [
    ["default", "Theme default"],
    ["square", "Square"],
    ["soft", "Soft"],
    ["round", "Round"],
] as const;
const WIDTH_CHOICES = [
    ["default", "Theme default"],
    ["narrow", "Narrow"],
    ["wide", "Wide"],
] as const;
const HISTORY_CHOICES = [
    ["default", "Theme default"],
    ["show", "Show"],
    ["hide", "Hide"],
] as const;

/** The settings on top of a theme. */
export const lookRows = (h: H, model: Model, page: StatusPage): Html[] => {
    const draft = draftOf(page, model.fields);
    const key = (name: string) => `pageset.${page.id}.${name}`;
    const design = designOf(draft.design);
    const look = lookOf(draft);
    const set = (value: string) => Message.UpdatedField({ key: key("brand"), value });
    return [
        settingsRow(
            h,
            "Brand colour",
            "Links, buttons and the theme's own accents.",
            h.div(
                [h.Class("brand-field")],
                [
                    h.input([
                        h.Type("color"),
                        h.Class("brand-well"),
                        h.Value(look.brand || design.light.accent),
                        h.AriaLabel("Pick a brand colour"),
                        h.OnInput(set),
                    ]),
                    rowInput(h, model, key("brand"), page.brandColor, "Brand colour in hex", [
                        h.Placeholder("Theme's own"),
                        h.Class("mono"),
                        h.Spellcheck(false),
                    ]),
                    draft.brandColor === ""
                        ? h.empty
                        : h.button(
                              [h.Type("button"), h.Class("btn secondary"), h.OnClick(set(""))],
                              ["Clear"],
                          ),
                ],
            ),
        ),
        h.div(
            [h.Class("brand-notes small"), h.Role("status")],
            brandNotes(draft).map((note) => h.p([], [note])),
        ),
        look.brand === ""
            ? h.empty
            : settingsRow(
                  h,
                  '"Operational" colour',
                  "Degraded, outage and maintenance never change.",
                  rowSelect(
                      h,
                      model,
                      key("brandUp"),
                      page.brandUp ? "yes" : "no",
                      "Colour of Operational",
                      YES_NO_UP,
                  ),
              ),
        settingsRow(
            h,
            "Light or dark",
            "Or the visitor's own setting.",
            rowSelect(h, model, key("theme"), page.theme, "Light or dark", [
                ["auto", "Follow the visitor's system"],
                ["light", "Light"],
                ["dark", "Dark"],
            ]),
        ),
        settingsRow(
            h,
            "Corners",
            undefined,
            rowSelect(h, model, key("corners"), page.corners, "Corners", CORNER_CHOICES),
        ),
        settingsRow(
            h,
            "Width",
            undefined,
            rowSelect(h, model, key("width"), page.width, "Width", WIDTH_CHOICES),
        ),
        settingsRow(
            h,
            "Daily history",
            "The bar or square for each day.",
            rowSelect(h, model, key("history"), page.history, "Daily history", HISTORY_CHOICES),
        ),
        design.image
            ? settingsRow(
                  h,
                  "Header image",
                  "An https address of a wide picture.",
                  rowInput(h, model, key("header"), page.headerUrl, "Header image address", [
                      h.Placeholder("https://example.com/header.jpg"),
                  ]),
              )
            : h.empty,
    ];
};

/** Two or three buttons, one pressed. */
export const segmented = (
    h: H,
    label: string,
    key: string,
    value: string,
    choices: readonly (readonly [string, string])[],
    className = "",
): Html =>
    h.div(
        [h.Class(`seg ${className}`.trim()), h.Role("group"), h.AriaLabel(label)],
        choices.map(([choice, text]) =>
            h.button(
                [
                    h.Type("button"),
                    h.AriaPressed(String(choice === value)),
                    h.OnClick(Message.UpdatedField({ key, value: choice })),
                ],
                [text],
            ),
        ),
    );

export const previewPane = (h: H, model: Model, page: StatusPage): Html => {
    const draft = draftOf(page, model.fields);
    const mode = (model.fields["preview.mode"] || (draft.theme === "dark" ? "dark" : "light")) as
        | "light"
        | "dark";
    const state = (model.fields["preview.state"] || "fine") as Scenario;
    const device = model.fields["preview.device"] || "desktop";
    const saved = model.pagePreview?.pageId === page.id ? model.pagePreview.page : null;
    return h.aside(
        [h.Class("editor-preview"), h.AriaLabel("Preview")],
        [
            h.div(
                [h.Class("preview-bar")],
                [
                    segmented(h, "Light or dark preview", "preview.mode", mode, [
                        ["light", "Light"],
                        ["dark", "Dark"],
                    ]),
                    segmented(h, "Preview size", "preview.device", device, [
                        ["desktop", "Desktop"],
                        ["phone", "Phone"],
                    ]),
                    segmented(h, "Preview state", "preview.state", state, [
                        ["fine", "All fine"],
                        ["down", "Something down"],
                    ]),
                ],
            ),
            saved === null
                ? model.errors[`preview:${page.id}`] === undefined
                    ? h.p([h.Class("preview-box muted")], ["Loading the preview…"])
                    : problem(h, model, `preview:${page.id}`)
                : h.keyed("div")(
                      `preview-${page.id}`,
                      [
                          h.Class("preview-box"),
                          h.DataAttribute("device", device),
                          h.DataAttribute(
                              "page",
                              JSON.stringify({
                                  page: previewPage(saved, draft, {
                                      state,
                                      mode,
                                      now: model.now,
                                      mail: model.workspace?.mail === true,
                                  }),
                                  now: model.now,
                              }),
                          ),
                          h.OnMount(PreviewFrame()),
                      ],
                      [h.iframe([h.Title("Preview of your status page")], [])],
                  ),
            h.p(
                [h.Class("muted small")],
                ["Only you see this. Visitors see the change after you save."],
            ),
        ],
    );
};
