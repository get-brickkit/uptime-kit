/**
 * Ported from dithercn (https://dithercn.dev, https://github.com/opencoredev/dithercn),
 * registry item "dither-core", file lib/dither/style.ts (fill variants: `fillTile`,
 * `ditherRamp`, `fillStyle`). MIT licensed, see ./LICENSE.
 * Changes: plain TypeScript, styles are `Record<string, string>`; the bloom and series-colour
 * helpers are left out.
 *
 * How a shape is filled.
 * `gradient`: dense at one edge, thinning through dither levels.
 * `dotted`: a sparse staggered lattice of single cells.
 * `hatched`: diagonal lines one cell wide.
 * `solid`: flat colour.
 */

import { getThresholdMap, type DitherMatrix } from "./matrices";
import { cellsPath, ditherMask, svgUrl, times, type Css } from "./pattern";

export type FillVariant = "gradient" | "dotted" | "hatched" | "solid";

/** The side of a shape where a gradient fill is densest. */
export type FillEdge = "top" | "bottom" | "left" | "right";

/** One tile of a texture: its side in cells and the inked cells as a path. */
export interface FillTile {
    size: number;
    path: string;
}

// Dots on a staggered lattice: every other cell, rows offset by one.
const DOTTED: FillTile = {
    path: cellsPath(4, 4, (x, y) => y % 2 === 0 && (x + y / 2) % 2 === 0),
    size: 4,
};

// Rising diagonals, one cell wide, four cells apart.
const HATCHED: FillTile = {
    path: cellsPath(4, 4, (x, y) => (x + y) % 4 === 3),
    size: 4,
};

/** The repeating tile of a textured variant. */
export const fillTile = (variant: "dotted" | "hatched"): FillTile =>
    variant === "dotted" ? DOTTED : HATCHED;

export interface RampOptions {
    /** Side where the ramp is densest. */
    edge: FillEdge;
    /** Length of the fade in cells. */
    length: number;
    /** Total length of the tile in cells, at least `length`. Past the fade it holds `to`. */
    extent?: number;
    /** Coverage at the edge, 0 to 1. */
    from: number;
    /** Coverage at the far end of the fade, 0 to 1. */
    to: number;
    matrix?: DitherMatrix;
}

export interface RampTile {
    /** Tile width in cells. */
    width: number;
    /** Tile height in cells. */
    height: number;
    path: string;
}

const rampCache = new Map<string, RampTile>();

/**
 * A dithered ramp: coverage falls linearly from `from` at `edge` to `to` over `length` cells,
 * then holds. The tile is one matrix wide across the ramp, and its length is rounded up to
 * whole matrices so it lines up with a plain dither of the same matrix.
 */
export const ditherRamp = ({
    edge,
    length,
    extent = length,
    from,
    to,
    matrix = "bayer4",
}: RampOptions): RampTile => {
    const key = `${edge}:${length}:${extent}:${from}:${to}:${matrix}`;
    const cached = rampCache.get(key);
    if (cached !== undefined) return cached;
    const { size, thresholds } = getThresholdMap(matrix);
    const fade = Math.max(1, Math.round(length));
    const along = Math.ceil(Math.max(fade, extent) / size) * size;
    const vertical = edge === "top" || edge === "bottom";
    const width = vertical ? size : along;
    const height = vertical ? along : size;
    const levelAt = (index: number) => {
        const step = edge === "top" || edge === "left" ? index : along - 1 - index;
        return step >= fade ? to : from + (to - from) * ((step + 0.5) / fade);
    };
    const tile: RampTile = {
        height,
        path: cellsPath(
            width,
            height,
            (x, y) => levelAt(vertical ? y : x) > (thresholds[(y % size) * size + (x % size)] ?? 1),
        ),
        width,
    };
    rampCache.set(key, tile);
    return tile;
};

const EDGE_POSITION: Record<FillEdge, string> = {
    bottom: "left bottom",
    left: "left top",
    right: "right top",
    top: "left top",
};

export interface FillStyleOptions {
    /** Any CSS colour, or `var(--c)`. Default `var(--dither-ink)`. */
    color?: string;
    /** Cell size: CSS pixels or any CSS length. Default `var(--dither-cell)`. */
    cell?: number | string;
    /** Gradient only: the dense side. Default `bottom`. */
    edge?: FillEdge;
    /** Gradient only: length of the fade in cells. Default 24. */
    length?: number;
    /** Gradient only: coverage at the edge. Default 1. */
    from?: number;
    /** Gradient only: coverage past the fade. Default 0.0625 (one cell in 16). */
    to?: number;
    matrix?: DitherMatrix;
}

/**
 * Styles that paint an element with a fill variant: a background colour and, for every variant
 * but `solid`, a tiled CSS mask. The element needs a size; children are masked too, so put
 * content in a sibling.
 */
export const fillStyle = (
    variant: FillVariant,
    {
        color = "var(--dither-ink)",
        cell = "var(--dither-cell)",
        edge = "bottom",
        length = 24,
        from = 1,
        to = 0.0625,
        matrix = "bayer4",
    }: FillStyleOptions = {},
): Css => {
    const css: Css = { "background-color": color };
    if (variant === "solid") return css;
    const mask = (image: string, size: string, extra: Css = {}): Css => ({
        "-webkit-mask-image": image,
        "-webkit-mask-size": size,
        "mask-image": image,
        "mask-size": size,
        ...Object.fromEntries(
            Object.entries(extra).flatMap(([k, v]) => [
                [k, v],
                [`-webkit-${k}`, v],
            ]),
        ),
    });
    if (variant === "dotted" || variant === "hatched") {
        const { size, path } = fillTile(variant);
        return { ...css, ...mask(svgUrl(size, size, path), times(cell, size)) };
    }
    // A ramp along the edge, unioned with the plain floor level. Bayer sets nest, so the union
    // is exact where both are anchored to the same edge.
    const ramp = ditherRamp({ edge, from, length, matrix, to });
    const { size } = getThresholdMap(matrix);
    const image = `${svgUrl(ramp.width, ramp.height, ramp.path)}, ${ditherMask(to, matrix)}`;
    const sizes = `${times(cell, ramp.width)} ${times(cell, ramp.height)}, ${times(cell, size)}`;
    const vertical = edge === "top" || edge === "bottom";
    return {
        ...css,
        ...mask(image, sizes, {
            "mask-position": `${EDGE_POSITION[edge]}, ${EDGE_POSITION[edge]}`,
            "mask-repeat": `${vertical ? "repeat-x" : "repeat-y"}, repeat`,
        }),
    };
};
