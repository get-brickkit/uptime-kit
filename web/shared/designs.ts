/**
 * The themes a status page can take. The app calls them themes; the field is `design`, because
 * `theme` already means light or dark. A theme is one entry here: what the page is made of and its
 * colours. web/view/status.ts draws any entry, and web/themes.css styles each choice, so an
 * eleventh theme is one more entry and, at most, a little CSS.
 */
import { HEX_PATTERN, contrast, difference, isHex, onColor, warm } from "./color";

export { HEX_PATTERN };

export interface Palette {
    bg: string;
    surface: string;
    surface2: string;
    ink: string;
    muted: string;
    line: string;
    /** Links and buttons when the page sets no brand colour. */
    accent: string;
}

export interface Design {
    name: string;
    about: string;
    head: "plain" | "row" | "center" | "band" | "large";
    summary: "strip" | "card" | "bar" | "hero" | "soft" | "chart" | "line";
    list:
        | "cards"
        | "card"
        | "grid"
        | "tiles"
        | "hairlines"
        | "words"
        | "dense"
        | "blocks"
        | "split";
    history: "bars" | "squares" | "none";
    days: 30 | 90;
    /** Where incidents and maintenance go: before the services, or in a second column. */
    events: "above" | "aside";
    width: "narrow" | "medium" | "wide";
    type: "sans" | "system" | "serif";
    corners: "square" | "soft" | "round";
    /** The summary bar takes the brand colour while all is well, where that cannot be read as trouble. */
    fill?: true;
    /** Whether the theme has a place for a header image. */
    image: boolean;
    /** The colours are the app's own, already in web/style.css. */
    app?: true;
    light: Palette;
    dark: Palette;
}

const designs = {
    signal: {
        name: "Signal",
        about: "The Wakebird look: a status strip, a card for each service and 90 days of bars.",
        head: "plain",
        summary: "strip",
        list: "cards",
        history: "bars",
        days: 90,
        events: "above",
        width: "medium",
        type: "sans",
        corners: "soft",
        image: false,
        app: true,
        light: {
            bg: "#f3f5f8",
            surface: "#ffffff",
            surface2: "#faf9f5",
            ink: "#15171c",
            muted: "#5d6370",
            line: "#e4e1d8",
            accent: "#2745d9",
        },
        dark: {
            bg: "#0f1216",
            surface: "#16191f",
            surface2: "#1b1f26",
            ink: "#eceef2",
            muted: "#9aa1ae",
            line: "#272c35",
            accent: "#8ea2ff",
        },
    },
    compact: {
        name: "Compact",
        about: "A narrow column, a summary card and every service in one dense list.",
        head: "row",
        summary: "card",
        list: "card",
        history: "bars",
        days: 90,
        events: "above",
        width: "narrow",
        type: "sans",
        corners: "soft",
        image: false,
        light: {
            bg: "#ffffff",
            surface: "#ffffff",
            surface2: "#f7f7f8",
            ink: "#18181b",
            muted: "#64646d",
            line: "#e7e7ea",
            accent: "#18181b",
        },
        dark: {
            bg: "#141416",
            surface: "#18181b",
            surface2: "#1f1f23",
            ink: "#ededf0",
            muted: "#9d9da6",
            line: "#2b2b31",
            accent: "#ededf0",
        },
    },
    grid: {
        name: "Grid",
        about: "A solid summary bar over an optional image, and services in two columns.",
        head: "row",
        summary: "bar",
        list: "grid",
        history: "bars",
        days: 90,
        events: "above",
        width: "medium",
        type: "system",
        corners: "soft",
        image: true,
        light: {
            bg: "#f5f6f8",
            surface: "#ffffff",
            surface2: "#eef0f4",
            ink: "#1f2430",
            muted: "#565f6d",
            line: "#dbdfe6",
            accent: "#0b5cc4",
        },
        dark: {
            bg: "#101216",
            surface: "#171a20",
            surface2: "#1e222a",
            ink: "#e5e9f0",
            muted: "#949baa",
            line: "#2d323c",
            accent: "#74b2ff",
        },
    },
    midnight: {
        name: "Midnight",
        about: "Deep blue and wide: services on the left, incidents and maintenance on the right.",
        head: "row",
        summary: "chart",
        list: "tiles",
        history: "none",
        days: 90,
        events: "aside",
        width: "wide",
        type: "sans",
        corners: "round",
        image: false,
        light: {
            bg: "#f2f4fc",
            surface: "#ffffff",
            surface2: "#e9ecf9",
            ink: "#141933",
            muted: "#545c7e",
            line: "#dde1f2",
            accent: "#3b48c2",
        },
        dark: {
            bg: "#0e1228",
            surface: "#171c39",
            surface2: "#20264a",
            ink: "#ebeefc",
            muted: "#a2abd0",
            line: "#2a325a",
            accent: "#9dabff",
        },
    },
    ribbon: {
        name: "Ribbon",
        about: "No cards: tall bars, fine lines between services and a solid summary bar.",
        head: "row",
        summary: "bar",
        fill: true,
        list: "hairlines",
        history: "bars",
        days: 90,
        events: "above",
        width: "medium",
        type: "sans",
        corners: "soft",
        image: false,
        light: {
            bg: "#ffffff",
            surface: "#ffffff",
            surface2: "#f6f6f6",
            ink: "#0b0b0c",
            muted: "#636366",
            line: "#e9e9eb",
            accent: "#0a58d0",
        },
        dark: {
            bg: "#0a0a0b",
            surface: "#0f0f11",
            surface2: "#17171a",
            ink: "#eeeeef",
            muted: "#a0a0a6",
            line: "#27272b",
            accent: "#66a8ff",
        },
    },
    banner: {
        name: "Banner",
        about: "A full-width band in your colour with your logo in the middle.",
        head: "band",
        summary: "bar",
        list: "card",
        history: "bars",
        days: 90,
        events: "above",
        width: "medium",
        type: "system",
        corners: "soft",
        image: true,
        light: {
            bg: "#ffffff",
            surface: "#ffffff",
            surface2: "#f4f6f7",
            ink: "#20242b",
            muted: "#59606c",
            line: "#e2e5e9",
            accent: "#0c5f66",
        },
        dark: {
            bg: "#16181c",
            surface: "#1d2025",
            surface2: "#25292f",
            ink: "#e9ebef",
            muted: "#9fa6b2",
            line: "#30343d",
            accent: "#5cc9c9",
        },
    },
    hello: {
        name: "Hello",
        about: "One big tick and a plain sentence, then services with their state in words.",
        head: "row",
        summary: "hero",
        list: "words",
        history: "none",
        days: 90,
        events: "above",
        width: "medium",
        type: "system",
        corners: "round",
        image: false,
        light: {
            bg: "#ffffff",
            surface: "#ffffff",
            surface2: "#f7f7f8",
            ink: "#1c1c20",
            muted: "#5e5e66",
            line: "#e5e5e9",
            accent: "#1552bd",
        },
        dark: {
            bg: "#121215",
            surface: "#19191d",
            surface2: "#212126",
            ink: "#ededf1",
            muted: "#9f9fa9",
            line: "#2d2d33",
            accent: "#85b4ff",
        },
    },
    directory: {
        name: "Directory",
        about: "For many services: dense columns of names and states, without history.",
        head: "center",
        summary: "line",
        list: "dense",
        history: "none",
        days: 90,
        events: "above",
        width: "wide",
        type: "system",
        corners: "soft",
        image: false,
        light: {
            bg: "#ffffff",
            surface: "#ffffff",
            surface2: "#f4f4f6",
            ink: "#202024",
            muted: "#66666d",
            line: "#dfdfe4",
            accent: "#0a5cbc",
        },
        dark: {
            bg: "#0d0d0f",
            surface: "#151518",
            surface2: "#1d1d21",
            ink: "#f1f1f3",
            muted: "#9b9ba3",
            line: "#2a2a30",
            accent: "#62acff",
        },
    },
    paper: {
        name: "Paper",
        about: "Warm paper, a serif title and the last 30 days as large squares.",
        head: "row",
        summary: "bar",
        list: "blocks",
        history: "squares",
        days: 30,
        events: "above",
        width: "medium",
        type: "serif",
        corners: "soft",
        image: false,
        light: {
            bg: "#f7f2e8",
            surface: "#fffdf8",
            surface2: "#f1eadb",
            ink: "#24201a",
            muted: "#665e50",
            line: "#e5ddcc",
            accent: "#2c5e50",
        },
        dark: {
            bg: "#1a1815",
            surface: "#23201b",
            surface2: "#2c2821",
            ink: "#ede7da",
            muted: "#aaa191",
            line: "#38332a",
            accent: "#93c9b6",
        },
    },
    headline: {
        name: "Headline",
        about: "A very large title, a wide page and each group beside its services.",
        head: "large",
        summary: "soft",
        list: "split",
        history: "bars",
        days: 90,
        events: "above",
        width: "wide",
        type: "sans",
        corners: "soft",
        image: false,
        light: {
            bg: "#ffffff",
            surface: "#ffffff",
            surface2: "#f6f6f3",
            ink: "#191918",
            muted: "#5f5f5b",
            line: "#e3e3de",
            accent: "#1b52bd",
        },
        dark: {
            bg: "#101010",
            surface: "#161616",
            surface2: "#1e1e1e",
            ink: "#f1f1ef",
            muted: "#a2a29e",
            line: "#2e2e2c",
            accent: "#84b0ff",
        },
    },
} satisfies Record<string, Design>;

export type DesignId = keyof typeof designs;
export const DESIGNS: Record<DesignId, Design> = designs;
export const DESIGN_IDS = Object.keys(designs) as [DesignId, ...DesignId[]];

export const CORNERS = ["default", "square", "soft", "round"] as const;
export const WIDTHS = ["default", "narrow", "wide"] as const;
export const HISTORY = ["default", "show", "hide"] as const;

/** The colours that carry a state. They are the same in every theme and never change. */
export const STATE_COLORS = {
    light: { up: "#17814f", warn: "#9a6200", down: "#c62f2b", maintenance: "#2c5bc2" },
    dark: { up: "#46c685", warn: "#f0b24a", down: "#ff7a73", maintenance: "#8fb0ff" },
} as const;

/** What a page stores, as the server sends it. */
export interface LookSettings {
    design: string;
    brandColor: string;
    brandUp: boolean;
    corners: string;
    width: string;
    history: string;
    headerUrl: string;
}

export const DEFAULT_LOOK: LookSettings = {
    design: "signal",
    brandColor: "",
    brandUp: false,
    corners: "default",
    width: "default",
    history: "default",
    headerUrl: "",
};

export const designOf = (id: string): Design =>
    Object.hasOwn(designs, id) ? DESIGNS[id as DesignId] : DESIGNS.signal;

/** The look fields of a stored page, and nothing else of it. */
export const lookSettings = (row: LookSettings): LookSettings => ({
    design: row.design,
    brandColor: row.brandColor,
    brandUp: row.brandUp,
    corners: row.corners,
    width: row.width,
    history: row.history,
    headerUrl: row.headerUrl,
});

export type Mode = "light" | "dark";
const MODES = ["light", "dark"] as const;

// How far a brand colour must look from the degraded and outage colours to stand for "up".
// About what the built-in green manages against them for the colour blind.
const APART = 6;

/** Whether nobody would read this colour as degraded or an outage, colour blind or not. */
const brandIsCalm = (brand: string, mode: Mode): boolean =>
    !warm(brand) &&
    difference(brand, STATE_COLORS[mode].warn) >= APART &&
    difference(brand, STATE_COLORS[mode].down) >= APART;

/** Whether the brand colour can stand for "Operational": calm, and readable as a word, also on a badge's tint. */
export const brandReadsAsUp = (brand: string, mode: Mode, surface: string): boolean =>
    brandIsCalm(brand, mode) && contrast(brand, surface) >= 4.8;

const brandReadsAsText = (brand: string, palette: Palette) =>
    contrast(brand, palette.bg) >= 4.5 && contrast(brand, palette.surface) >= 4.5;

export interface Look {
    id: DesignId;
    design: Design;
    brand: string;
    corners: Design["corners"];
    width: Design["width"];
    history: Design["history"];
    /** The owner turned history off, the page chart included. */
    hidden: boolean;
    headerUrl: string;
    /** For web/themes.css: one attribute for each choice. */
    attributes: Record<string, string>;
    /** Colours as custom properties, `--l-*` for light and `--d-*` for dark. */
    colors: Record<string, string>;
}

/** Turn what a page stores into what the view draws. Anything unknown falls back to the theme. */
export function lookOf(settings: LookSettings): Look {
    const id = (Object.hasOwn(designs, settings.design) ? settings.design : "signal") as DesignId;
    const design = DESIGNS[id];
    const pick = <T extends string>(value: string, all: readonly string[], fallback: T): T =>
        value !== "default" && all.includes(value) ? (value as T) : fallback;
    const corners = pick<Design["corners"]>(settings.corners, CORNERS, design.corners);
    const width = pick<Design["width"]>(settings.width, WIDTHS, design.width);
    const history =
        settings.history === "hide"
            ? "none"
            : settings.history === "show" && design.history === "none"
              ? "bars"
              : design.history;
    const brand = isHex(settings.brandColor) ? settings.brandColor.toLowerCase() : "";
    const headerUrl =
        design.image && /^https:\/\/[^\s"'<>\\]+$/.test(settings.headerUrl)
            ? settings.headerUrl
            : "";

    const colors: Record<string, string> = {};
    const attributes: Record<string, string> = {
        design: id,
        head: design.head,
        summary: design.summary,
        list: design.list,
        history,
        width,
        corners,
        type: design.type,
        events: design.events,
    };
    if (!design.app) {
        attributes.skin = "theme";
        for (const mode of MODES)
            for (const [name, value] of Object.entries(design[mode]))
                colors[`--${mode[0]}-${name}`] = value;
    }
    if (brand !== "") {
        attributes.brand = "set";
        colors["--brand"] = brand;
        colors["--on-brand"] = onColor(brand);
        for (const mode of MODES) {
            const palette = design[mode];
            const key = `--${mode[0]}`;
            colors[`${key}-accent`] = brandReadsAsText(brand, palette) ? brand : palette.accent;
            const up = settings.brandUp && brandReadsAsUp(brand, mode, palette.surface);
            if (up) attributes.up = "brand";
            colors[`${key}-up`] = up ? brand : STATE_COLORS[mode].up;
            colors[`${key}-on-up`] = onColor(colors[`${key}-up`]!);
        }
    }
    // The band is a flat area, the same in both modes: the brand colour, or the theme's own.
    if (design.head === "band") {
        colors["--band"] = brand || design.light.accent;
        colors["--on-band"] = onColor(brand || design.light.accent);
    }
    if (design.fill) {
        attributes.fill = "set";
        for (const mode of MODES) {
            const { accent } = design[mode];
            const fill =
                brand === "" ? accent : brandIsCalm(brand, mode) ? brand : STATE_COLORS[mode].up;
            colors[`--${mode[0]}-fill`] = fill;
            colors[`--${mode[0]}-on-fill`] = onColor(fill);
        }
    }
    return {
        id,
        design,
        brand,
        corners,
        width,
        history,
        hidden: settings.history === "hide",
        headerUrl,
        attributes,
        colors,
    };
}

/**
 * CSS for the moment before the page is drawn, so a dark page never starts light. It is written
 * into the HTML, so it holds colours of the registry only, never something a person typed.
 */
export const firstPaint = (page: { design: string; theme: string }): string => {
    const design = designOf(page.design);
    const paint = (mode: Mode) =>
        `body,.pub:not([data-design]){background:${design[mode].bg};color:${design[mode].ink}}`;
    return page.theme === "light" || page.theme === "dark"
        ? paint(page.theme)
        : `${paint("light")}@media (prefers-color-scheme:dark){${paint("dark")}}`;
};

/** What the editor tells the person about their colour, one line for each thing it could not do. */
export function brandNotes(settings: LookSettings): string[] {
    const { brand, design } = lookOf(settings);
    if (brand === "") return [];
    const where = (failed: (mode: Mode) => boolean) => {
        const modes = MODES.filter(failed);
        return modes.length === 2 ? "both modes" : modes[0] && `${modes[0]} mode`;
    };
    const notes: string[] = [];
    const text = where((mode) => !brandReadsAsText(brand, design[mode]));
    if (text)
        notes.push(
            `This colour is hard to read as text in ${text}, so links keep the theme's colour there.`,
        );
    const up = settings.brandUp
        ? where((mode) => !brandReadsAsUp(brand, mode, design[mode].surface))
        : undefined;
    if (up)
        notes.push(
            `"Operational" stays green in ${up}: this colour is too close to the warning colours or to the background.`,
        );
    return notes;
}
