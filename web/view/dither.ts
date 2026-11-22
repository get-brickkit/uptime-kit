import { Effect, Schema } from "effect";
import { Mount } from "foldkit";
import type { Html } from "foldkit/html";
import { ditherPath, fillTile, SCENES, startShader } from "../dither";
import { Message } from "../model";
import type { H } from "./ui";

/** The dithered pieces the screens share: the animated background, status textures, charts and loader. Built on web/dither. */

// BACKGROUND: the one WebGL canvas of a page

export const Backdrop = Mount.define("DitherBackdrop", {
    args: { scene: Schema.Literals(["hero", "panel"]) },
    messages: [Message.CompletedMountBackdrop],
    execute: ({ element, scene }) =>
        Effect.gen(function* () {
            // The stop function removes the canvas, the observers and the frame loop, and releases the GL context.
            yield* Effect.acquireRelease(
                Effect.sync(() => startShader(element as HTMLElement, SCENES[scene])),
                (stop) => Effect.sync(stop),
            );
            return Message.CompletedMountBackdrop();
        }),
});

/** A decorative animated dither filling its (positioned) parent. Draw at most one per page. */
export const backdrop = (h: H, scene: "hero" | "panel"): Html =>
    // Keyed, so another page never reuses this div with the canvas still in it: it is replaced, and the canvas stops.
    h.keyed("div")(
        `dither-${scene}`,
        [h.Class("dither-stage"), h.AriaHidden(true), h.OnMount(Backdrop({ scene }))],
        [],
    );

// STATUS TEXTURES: a status is a colour, a texture and a word

export type Kind = "up" | "warn" | "down" | "maint" | "none";

const KIND_TONE: Record<Kind, string> = {
    up: "up",
    warn: "warn",
    down: "down",
    maint: "maintenance",
    none: "none",
};

/** The class pair that paints a cell: its colour (`tone-*`) and its texture (`k-*`, defined in web/dither/sheet.ts). */
export const kindClass = (kind: Kind): string => `tone-${KIND_TONE[kind]} k-${kind}`;

/** One sample of a bar. */
export const tick = (h: H, kind: Kind, title?: string): Html =>
    h.span([h.Class(`tick ${kindClass(kind)}`), ...(title ? [h.Title(title)] : [])], []);

/** One day of a bar. */
export const dayCell = (h: H, kind: Kind, title: string): Html =>
    h.span([h.Class(`day ${kindClass(kind)}`), h.Title(title)], []);

export const LEGEND_CHECKS = [
    ["up", "Up"],
    ["down", "Down"],
    ["maint", "Maintenance"],
    ["none", "No data"],
] as const satisfies readonly (readonly [Kind, string])[];

export const LEGEND_DAYS = [
    ["up", "Operational"],
    ["warn", "Degraded"],
    ["down", "Outage"],
    ["none", "No data"],
] as const satisfies readonly (readonly [Kind, string])[];

/** What each texture means, in words, beside a swatch of it. */
export const legend = (h: H, items: readonly (readonly [Kind, string])[]): Html =>
    h.ul(
        [h.Class("legend muted small"), h.AriaLabel("How to read the bars")],
        items.map(([kind, label]) =>
            h.li(
                [],
                [
                    h.span([h.Class(`swatch ${kindClass(kind)}`), h.AriaHidden(true)], []),
                    h.span([], [label]),
                ],
            ),
        ),
    );

// SVG FILLS: dithered area under a line

const num = (n: number) => String(Math.round(n * 10) / 10);

/**
 * A dithered area under a line: three layers of one shape, thin everywhere and denser near the
 * line. The layers are SVG patterns of Bayer levels, so the dots stay crisp at any width.
 * `area` is the closed path, `bands` are how far below the line (in user units) each denser
 * layer reaches.
 */
const areaFill = (
    h: H,
    uid: string,
    area: string,
    size: { width: number; height: number },
    cell: number,
    bands: readonly [number, number],
): Html[] => {
    const levels = [3 / 16, 7 / 16, 12 / 16] as const;
    const tile = 4 * cell;
    const pattern = (id: string, path: string) =>
        h.pattern(
            [
                h.Id(id),
                h.Width(String(tile)),
                h.Height(String(tile)),
                h.PatternUnits("userSpaceOnUse"),
                h.ShapeRendering("crispEdges"),
            ],
            [h.path([h.D(path), h.Transform(`scale(${cell})`), h.Class("px")], [])],
        );
    const near = (index: 1 | 2) => {
        const drop = bands[index - 1] ?? 0;
        return [
            h.mask(
                [h.Id(`${uid}-m${index}`)],
                [
                    h.rect(
                        [
                            h.X("0"),
                            h.Y("0"),
                            h.Width(num(size.width)),
                            h.Height(num(size.height)),
                            h.Fill("white"),
                        ],
                        [],
                    ),
                    h.path(
                        [
                            h.D(area),
                            h.Transform(`translate(0 ${num(drop)})`),
                            h.Fill("black"),
                            h.ShapeRendering("crispEdges"),
                        ],
                        [],
                    ),
                ],
            ),
            h.path(
                [h.D(area), h.Fill(`url(#${uid}-p${index})`), h.Mask(`url(#${uid}-m${index})`)],
                [],
            ),
        ];
    };
    return [
        h.defs(
            [],
            levels.map((level, i) => pattern(`${uid}-p${i}`, ditherPath(level))),
        ),
        h.path([h.D(area), h.Fill(`url(#${uid}-p0)`)], []),
        ...near(1),
        ...near(2),
    ];
};

/** A hatched fill for outage bars: diagonal lines, so an outage is not only red. */
const outageFill = (h: H, id: string, cell: number): Html => {
    const { size, path } = fillTile("hatched");
    return h.pattern(
        [
            h.Id(id),
            h.Width(String(size * cell)),
            h.Height(String(size * cell)),
            h.PatternUnits("userSpaceOnUse"),
            h.ShapeRendering("crispEdges"),
        ],
        [h.path([h.D(path), h.Transform(`scale(${cell})`), h.Class("px-down")], [])],
    );
};

export { areaFill, outageFill };

/**
 * A small trend line over a dithered area, with its numbers as text for assistive tech. `uid`
 * must be unique on the page (it names the SVG patterns).
 */
export const sparkline = (h: H, uid: string, values: readonly number[], label: string): Html => {
    const width = 160;
    const height = 40;
    const inset = 3;
    if (values.length < 2) return h.span([h.Class("spark muted small")], ["Not enough checks yet"]);
    const lo = Math.min(...values);
    const hi = Math.max(...values);
    const span = hi - lo || 1;
    const points = values.map((v, i) => ({
        x: inset + (i / (values.length - 1)) * (width - inset * 2),
        y: inset + (1 - (v - lo) / span) * (height - inset * 2 - 2),
    }));
    const line = points.map((p, i) => `${i === 0 ? "M" : "L"}${num(p.x)} ${num(p.y)}`).join(" ");
    const last = points[points.length - 1]!;
    const area = `${line} L${num(last.x)} ${height} L${num(points[0]!.x)} ${height} Z`;
    return h.svg(
        [
            h.ViewBox(`0 0 ${width} ${height}`),
            h.Class("spark"),
            h.Role("img"),
            h.AriaLabel(
                `${label}: latest ${values[values.length - 1]}, lowest ${lo}, highest ${hi}`,
            ),
        ],
        [
            ...areaFill(h, uid, area, { width, height }, 2, [10, 4]),
            h.path([h.D(line), h.Class("spark-line")], []),
            h.circle([h.Cx(num(last.x)), h.Cy(num(last.y)), h.R("2.5"), h.Class("spark-dot")], []),
        ],
    );
};

// LOADER

/** A dithered bar with a bright head sweeping over a faint track, and the words beside it. */
export const loader = (h: H, label: string): Html =>
    h.p(
        [h.Class("loader muted"), h.Role("status")],
        [h.span([h.Class("loader-bar"), h.AriaHidden(true)], []), h.span([], [label])],
    );
