import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Html } from "foldkit";
import { emptyModel, update, view, AppRoute, Message } from "../web/app";
import { pageSettingsPayload } from "../web/forms";
import { previewPage } from "../web/preview";
import type { PublicPage, StatusPage } from "../web/schemas";
import { contrast, difference, onColor, warm } from "../web/shared/color";
import {
    DEFAULT_LOOK,
    DESIGNS,
    DESIGN_IDS,
    STATE_COLORS,
    brandNotes,
    brandReadsAsUp,
    firstPaint,
    lookOf,
} from "../web/shared/designs";
import { combinedDays, sentence, stateOf } from "../web/view/status-blocks";

const MODES = ["light", "dark"] as const;

/** `color-mix(in srgb, a share, b)`, as web/themes.css tints a surface. */
const mix = (a: string, share: number, b: string) =>
    `#${[1, 3, 5]
        .map((at) =>
            Math.round(
                parseInt(a.slice(at, at + 2), 16) * share +
                    parseInt(b.slice(at, at + 2), 16) * (1 - share),
            )
                .toString(16)
                .padStart(2, "0"),
        )
        .join("")}`;

const sheet = (name: string) =>
    [
        ...readFileSync(join(import.meta.dir, `../web/${name}.css`), "utf8")
            .replace(/\/\*[\s\S]*?\*\//g, "")
            .matchAll(/([^{}]+)\{([^{}]*)\}/g),
    ].flatMap(([, selectors, body]) =>
        selectors!
            .split(/,(?![^(]*\))/)
            .map((s) => ({ selector: s.trim().replace(/\s+/g, " "), body: body! })),
    );
const rules = [...sheet("style"), ...sheet("themes")];

/** How many classes and attributes a selector counts for: what is in :where() counts for none. */
const classes = (selector: string) => {
    let s = selector;
    for (let at = s.indexOf(":where("); at >= 0; at = s.indexOf(":where(")) {
        let end = at + 7;
        for (let depth = 1; depth > 0; end++) depth += s[end] === "(" ? 1 : s[end] === ")" ? -1 : 0;
        s = s.slice(0, at) + s.slice(end);
    }
    s = s.replace(/:is\(([^,)]*)[^)]*\)/g, "$1").replace(/:(has|not)\(/g, " ");
    return (s.match(/\.[\w-]+|\[[^\]]+\]|(?<!:):[\w-]+/g) ?? []).length;
};

describe("the themes' sheet", () => {
    it("is no stronger than Signal's, so that custom CSS wins over a theme too", () => {
        expect(classes(":where(.a .b:has(.c)) .d > li:where(.e)")).toBe(1);
        expect(classes(".a:is(.b, .c):has(.d)")).toBe(3);
        // Each of these answers a rule of style.css that is as strong.
        const answers = [
            /^\.skin\[data-brand\]\[data-theme="(light|dark)"\]$/,
            /^\.pub:where\(.*\)(:where\(.*\))? > \.pub-head(:where\(.*\))?$/,
            /^\.pub\[data-theme\]:where\(/,
            /:is\(\.pub-incident, \.pub-post\)$/,
            /\.btn:where\(\.primary\)$/,
        ];
        const strong = sheet("themes")
            .filter(({ selector }) => /pub|skin/.test(selector) && !/pub-try/.test(selector))
            .filter(({ selector }) => classes(selector) > 1)
            .filter(({ selector }) => !answers.some((known) => known.test(selector)));
        expect(strong.map(({ selector }) => selector)).toEqual([]);
    });
});

describe("the themes", () => {
    it("are ten, and Signal is what a page has until it chooses", () => {
        expect(DESIGN_IDS).toHaveLength(10);
        expect(DEFAULT_LOOK.design).toBe("signal");
        // Signal brings no colours of its own, so the page keeps the ones it always had.
        expect(lookOf(DEFAULT_LOOK).colors).toEqual({});
    });

    for (const id of DESIGN_IDS)
        for (const mode of MODES)
            it(`${id} reads well in ${mode} mode`, () => {
                const p = DESIGNS[id][mode];
                const states = STATE_COLORS[mode];
                for (const under of [p.bg, p.surface])
                    for (const text of [p.ink, p.muted, p.accent])
                        expect(contrast(text, under)).toBeGreaterThanOrEqual(4.5);
                if (DESIGNS[id].app) return;
                // The grey tag of a notice, on its own tint.
                expect(contrast(p.muted, mix(p.muted, 0.05, p.surface))).toBeGreaterThanOrEqual(
                    4.5,
                );
                for (const state of Object.values(states)) {
                    // The word, and the mark drawn with the surface's colour in it.
                    expect(contrast(state, p.surface)).toBeGreaterThanOrEqual(4.5);
                    // The word on a badge's tint.
                    expect(contrast(state, mix(state, 0.05, p.surface))).toBeGreaterThanOrEqual(
                        4.2,
                    );
                    // Ink on the tinted head of a summary, an incident and the soft box.
                    expect(contrast(p.ink, mix(state, 0.14, p.surface))).toBeGreaterThanOrEqual(7);
                    expect(contrast(p.muted, mix(state, 0.07, p.surface))).toBeGreaterThanOrEqual(
                        4.5,
                    );
                    // The solid bar.
                    expect(
                        contrast(state, mode === "light" ? "#ffffff" : "#0b0d10"),
                    ).toBeGreaterThanOrEqual(4.5);
                }
            });
});

describe("a brand colour", () => {
    const look = (brandColor: string, more: Partial<typeof DEFAULT_LOOK> = {}) =>
        lookOf({ ...DEFAULT_LOOK, brandColor, ...more });

    it("always has readable text on it", () => {
        for (let r = 0; r <= 255; r += 51)
            for (let g = 0; g <= 255; g += 51)
                for (let b = 0; b <= 255; b += 51) {
                    const hex = `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
                    expect(contrast(hex, onColor(hex))).toBeGreaterThanOrEqual(4.5);
                }
    });

    it("is used for links only where it can be read, and the editor says where it is not", () => {
        const yellow = look("#ffd500", { design: "compact" });
        expect(yellow.colors["--l-accent"]).toBe(DESIGNS.compact.light.accent);
        expect(yellow.colors["--d-accent"]).toBe("#ffd500");
        expect(yellow.colors["--on-brand"]).toBe("#000000");
        const notes = brandNotes({ ...DEFAULT_LOOK, design: "compact", brandColor: "#ffd500" });
        expect(notes).toHaveLength(1);
        expect(notes[0]).toContain("light mode");
        expect(
            brandNotes({ ...DEFAULT_LOOK, design: "compact", brandColor: "#2563eb" }).join(),
        ).not.toContain("light mode");
        expect(brandNotes(DEFAULT_LOOK)).toEqual([]);
    });

    it("never stands for Operational when it looks like trouble, to any kind of sight", () => {
        for (const mode of MODES) {
            const { surface } = DESIGNS.compact[mode];
            for (const trouble of [
                "#ff0000",
                "#dc2626",
                "#ea580c",
                "#f97316",
                "#d97706",
                "#eab308",
                "#e11d48",
                STATE_COLORS[mode].warn,
                STATE_COLORS[mode].down,
            ])
                expect(brandReadsAsUp(trouble, mode, surface)).toBe(false);
        }
        // Green against red, seen by someone who cannot tell them apart, is far closer than blue.
        expect(difference("#16a34a", "#c62f2b")).toBeLessThan(difference("#2563eb", "#c62f2b"));
        expect(warm("#2563eb")).toBe(false);
        expect(brandReadsAsUp("#2563eb", "light", "#ffffff")).toBe(true);
        expect(brandReadsAsUp("#7c3aed", "light", "#ffffff")).toBe(true);
    });

    it("replaces the green only when asked, and leaves the other states alone", () => {
        expect(look("#7c3aed").colors["--l-up"]).toBe(STATE_COLORS.light.up);
        expect(look("#7c3aed", { brandUp: true }).colors["--l-up"]).toBe("#7c3aed");
        const orange = look("#ea580c", { brandUp: true });
        expect(orange.colors["--l-up"]).toBe(STATE_COLORS.light.up);
        expect(
            brandNotes({ ...DEFAULT_LOOK, brandColor: "#ea580c", brandUp: true }).join(),
        ).toContain("stays green in both modes");
        expect(Object.keys(orange.colors).join()).not.toMatch(/warn|down|maintenance/);
    });

    it("in no theme gives Operational and Outage one colour, and colours Operational only when asked", () => {
        for (const design of DESIGN_IDS)
            for (const [m, mode] of [
                ["l", "light"],
                ["d", "dark"],
            ] as const) {
                const { up, down } = STATE_COLORS[mode];
                for (const red of [STATE_COLORS.light.down, STATE_COLORS.dark.down, "#ff0000"])
                    for (const brandUp of [false, true]) {
                        const { colors } = look(red, { design, brandUp });
                        expect(colors[`--${m}-up`]).toBe(up);
                        expect(colors[`--${m}-fill`] ?? up).toBe(up);
                        expect(up as string).not.toBe(down);
                    }
                const allowed = brandReadsAsUp("#7c3aed", mode, DESIGNS[design][mode].surface);
                expect(look("#7c3aed", { design }).colors[`--${m}-up`]).toBe(up);
                expect(look("#7c3aed", { design, brandUp: true }).colors[`--${m}-up`]).toBe(
                    allowed ? "#7c3aed" : up,
                );
            }
        // The sheets give the word that colour and no other: never the accent, which is any brand.
        for (const { selector, body } of rules)
            if (/tone-up|pub-word|pub-state/.test(selector) && !selector.includes("data-fill"))
                expect({ selector, body }).toEqual({
                    selector,
                    body: expect.not.stringMatching(/(^|[\s;])(color|--c):[^;]*--(accent|brand)/),
                });
    });

    it("fills Ribbon's bar while all is well, and never with a warning colour", () => {
        const ribbon = { design: "ribbon" };
        expect(look("#7c3aed", ribbon).colors["--l-fill"]).toBe("#7c3aed");
        // An area with white text on it, so it need not be readable as text itself.
        expect(look("#2563eb", ribbon).colors["--d-fill"]).toBe("#2563eb");
        expect(look("#dc2626", ribbon).colors["--l-fill"]).toBe(STATE_COLORS.light.up);
        // Without a brand colour the bar is the green of every other theme.
        expect(lookOf({ ...DEFAULT_LOOK, ...ribbon }).attributes.fill).toBeUndefined();
    });
});

describe("a stored look", () => {
    it("is drawn from known values only, whatever is in the row", () => {
        const look = lookOf({
            design: "constructor",
            brandColor: "red;background:url(https://evil.test/x)",
            brandUp: true,
            corners: '"><script>',
            width: "9999px",
            history: "x",
            headerUrl: "javascript:alert(1)",
        });
        expect(look.id).toBe("signal");
        expect(look.colors).toEqual({});
        expect(look.headerUrl).toBe("");
        expect(JSON.stringify(look.attributes)).not.toMatch(/script|9999|evil/);
        expect(
            lookOf({ ...DEFAULT_LOOK, design: "grid", headerUrl: "http://x.test/a.png" }).headerUrl,
        ).toBe("");
        // An image is only for a theme with a place for it.
        const image = { ...DEFAULT_LOOK, headerUrl: "https://x.test/a.png" };
        expect(lookOf(image).headerUrl).toBe("");
        expect(lookOf({ ...image, design: "grid" }).headerUrl).toBe("https://x.test/a.png");
    });

    it("lets the owner override the theme's corners, width and history", () => {
        const custom = lookOf({
            ...DEFAULT_LOOK,
            design: "directory",
            corners: "square",
            width: "narrow",
            history: "show",
        });
        expect(custom.attributes).toMatchObject({
            corners: "square",
            width: "narrow",
            history: "bars",
        });
        expect(lookOf({ ...DEFAULT_LOOK, history: "hide" }).history).toBe("none");
    });

    it("paints the first frame in the theme's colours, from the registry alone", () => {
        expect(firstPaint({ design: "midnight", theme: "dark" })).toContain(
            DESIGNS.midnight.dark.bg,
        );
        expect(firstPaint({ design: "midnight", theme: "dark" })).not.toContain("@media");
        const auto = firstPaint({ design: "</style><script>", theme: "x{}" });
        expect(auto).toContain("prefers-color-scheme:dark");
        expect(auto).not.toMatch(/script|x\{\}/);
    });
});

const day = (day: string, uptime: number | null) => ({ day, uptime });
const service = (name: string, state = "up") => ({
    name,
    state,
    uptime90d: 99.9,
    uptime30d: 99.9,
    certDaysLeft: 12,
    days: [day("2026-12-24", 100), day("2026-12-25", null)],
});
const saved: PublicPage = {
    title: "Saved",
    description: "",
    logoUrl: "",
    footer: "",
    customCss: "",
    theme: "auto",
    look: DEFAULT_LOOK,
    locked: false,
    subscribe: false,
    overall: "degraded",
    groups: [{ name: "Core", monitors: [service("Site", "down"), service("API")] }],
    incidents: [{ monitor: "Site", since: 1 }],
    maintenance: [],
    posts: [],
};
const page: StatusPage = {
    id: "p1",
    slug: "s",
    title: "Typed",
    description: "",
    groups: [],
    domain: null,
    domainToken: null,
    domainVerifiedAt: null,
    logoUrl: "http://x.test/insecure.png",
    footer: "",
    customCss: "@import url(https://evil.test/a.css); h1{color:red}</style>",
    theme: "auto",
    showCertExpiry: false,
    noindex: false,
    locked: false,
    emailUpdates: "off",
    ...DEFAULT_LOOK,
    design: "midnight",
};

describe("the editor's preview", () => {
    it("shows the unsaved settings, cleaned as saving would clean them", () => {
        const shown = previewPage(saved, page, { state: "fine", mode: "dark", now: 0, mail: true });
        expect(shown).toMatchObject({ title: "Typed", theme: "dark", logoUrl: "" });
        expect(shown.look.design).toBe("midnight");
        expect(shown.customCss).not.toMatch(/import|evil|style/);
        expect(shown.groups[0]!.monitors[0]!.certDaysLeft).toBeNull();
    });

    it("shows the subscribe form only when it is on and the server can send mail", () => {
        const show = { state: "fine", mode: "light", now: 0 } as const;
        const on = { ...page, emailUpdates: "all" };
        expect(previewPage(saved, on, { ...show, mail: true }).subscribe).toBe(true);
        expect(previewPage(saved, on, { ...show, mail: false }).subscribe).toBe(false);
        expect(previewPage(saved, page, { ...show, mail: true }).subscribe).toBe(false);
    });

    it("can play a good day and a bad one with the page's own monitors", () => {
        const good = previewPage(saved, page, { state: "fine", mode: "light", now: 0, mail: true });
        expect(good.overall).toBe("operational");
        expect(good.incidents).toEqual([]);
        expect(good.groups[0]!.monitors.map((m) => m.state)).toEqual(["up", "up"]);
        const bad = previewPage(saved, page, {
            state: "down",
            mode: "light",
            now: 1e12,
            mail: true,
        });
        expect(bad.overall).toBe("degraded");
        expect(bad.groups[0]!.monitors.map((m) => m.state)).toEqual(["down", "up"]);
        expect(bad.incidents).toEqual([{ monitor: "Site", since: 1e12 - 18 * 60_000 }]);
        expect(bad.posts).toHaveLength(1);
        const one = { ...saved, groups: [{ name: "Core", monitors: [service("Site")] }] };
        expect(
            previewPage(one, page, { state: "down", mode: "light", now: 1e12, mail: true }).overall,
        ).toBe("outage");
        const none = { ...saved, groups: [] };
        expect(
            previewPage(none, page, { state: "down", mode: "light", now: 1e12, mail: true })
                .overall,
        ).toBe("unknown");
    });

    it("keeps the page being edited when an earlier page's answer comes late", () => {
        const on = emptyModel(AppRoute.StatusPage({ id: "b" }), 0);
        const mine = update(on, Message.LoadedPagePreview({ pageId: "b", page: saved })).model;
        expect(mine.pagePreview?.pageId).toBe("b");
        expect(
            update(mine, Message.LoadedPagePreview({ pageId: "a", page: saved })).model.pagePreview,
        ).toEqual(mine.pagePreview);
    });

    it("stays on the page it was sent, whatever is clicked in it", () => {
        const model = emptyModel(AppRoute.Preview(), 0);
        const got = update(model, Message.ReceivedPreview({ page: saved, now: 5 }));
        expect(got.model).toMatchObject({ framed: saved, now: 5 });
        const clicked = update(
            got.model,
            Message.ClickedLink({ request: { _tag: "External", href: "https://x.test/" } }),
        );
        expect(clicked.commands ?? []).toEqual([]);
    });
});

describe("saving a look", () => {
    it("refuses a colour that is not hex and an image that is not https", () => {
        for (const brand of ["orange", "#fff", "#12345g", "#123456;color:red"])
            expect(
                pageSettingsPayload(page, { "pageset.p1.logo": "", "pageset.p1.brand": brand }),
            ).toMatchObject({ ok: false });
        expect(
            pageSettingsPayload(page, {
                "pageset.p1.logo": "",
                "pageset.p1.header": "http://x.test/a.png",
            }),
        ).toMatchObject({ ok: false });
        expect(
            pageSettingsPayload(page, { "pageset.p1.logo": "", "pageset.p1.brand": "#0F766E" }),
        ).toMatchObject({
            ok: true,
            value: { data: { brandColor: "#0F766E", design: "midnight" } },
        });
    });
});

describe("a page without a state yet", () => {
    it("says whether its services are paused or new", () => {
        const of = (...states: string[]) =>
            sentence({
                ...saved,
                overall: "unknown",
                groups: [{ name: "Core", monitors: states.map((s) => service("a", s)) }],
            });
        expect(of("paused", "paused")).toBe("Checks are paused.");
        expect(of("paused", "pending")).toBe("No checks have run yet.");
        expect(of()).toBe("No services are listed here yet.");
    });

    it("names the services that no location checks", () => {
        const page = {
            ...saved,
            overall: "unchecked",
            groups: [{ name: "Core", monitors: [service("a", "unchecked"), service("b")] }],
        };
        expect(sentence(page)).toBe("1 of 2 services is not being checked right now: a.");
        expect(stateOf("unchecked")).toEqual(["warn", "Not checked"]);
        const silent = {
            ...page,
            overall: "nodata",
            groups: [
                { name: "Core", monitors: ["a", "b"].map((name) => service(name, "unknown")) },
                { name: "Rest", monitors: [service("c")] },
            ],
        };
        expect(sentence(silent)).toBe("2 of 3 services have no data right now: a, b.");
    });
});

describe("the chart over the whole page", () => {
    it("averages the services of each day and leaves a day without data empty", () => {
        const all = [
            { ...service("a"), days: [day("1", 100), day("2", null), day("3", 90)] },
            { ...service("b"), days: [day("1", 90), day("2", null), day("3", null)] },
        ];
        expect(combinedDays(all, 90)).toEqual([day("1", 95), day("2", null), day("3", 90)]);
        expect(combinedDays(all, 1)).toEqual([day("3", 90)]);
    });
});

describe("a page in each theme", () => {
    const text = (look: Partial<typeof DEFAULT_LOOK>, page: PublicPage = saved) => {
        const model = {
            ...emptyModel(AppRoute.Status({ slug: "s" }), 1e12),
            publicState: "ready",
            publicPage: { ...page, look: { ...DEFAULT_LOOK, ...look } },
        };
        const out: string[] = [];
        const walk = (n: any) => {
            if (!n) return;
            if (typeof n.text === "string") out.push(n.text);
            for (const c of n.children ?? []) walk(c);
        };
        walk(view(model, Html.inertHtml as never).body);
        return out.join("\n");
    };

    for (const design of DESIGN_IDS)
        it(`${design} says what is down in words, with history or without`, () => {
            for (const history of ["default", "show", "hide"]) {
                const shown = text({ design, history });
                expect(shown).toContain("Site is not responding");
                expect(shown).toContain("Outage");
                // To a screen reader too, where the page shows only a mark.
                expect(shown).toContain("Operational");
                if (!["words", "dense"].includes(DESIGNS[design].list))
                    expect(shown).toContain("99.90% uptime");
            }
            expect(text({ design }, { ...saved, groups: [], overall: "unknown" })).toContain(
                "Subscribe with RSS",
            );
        });

    for (const design of DESIGN_IDS)
        it(`${design} does not say that all is well when a service has no data or is not checked`, () => {
            const fine = /All systems operational|Everything is up|not aware of any problems/;
            const of = (overall: string, state: string) =>
                text(
                    { design },
                    {
                        ...saved,
                        overall,
                        groups: [{ name: "Core", monitors: [service("a", state), service("b")] }],
                    },
                );
            expect(of("operational", "up")).toMatch(fine);
            for (const [overall, state, headline] of [
                ["unchecked", "unchecked", /not being checked/],
                ["nodata", "unknown", /no data/],
            ] as const) {
                expect(of(overall, state)).not.toMatch(fine);
                expect(of(overall, state)).toMatch(headline);
            }
        });
});
