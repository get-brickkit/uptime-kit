/**
 * Ported from dithercn (https://dithercn.dev, https://github.com/opencoredev/dithercn),
 * registry item "dither-core", file lib/dither/pattern.tsx. MIT licensed, see ./LICENSE.
 * Changes: plain TypeScript, no React; styles are plain `Record<string, string>` objects;
 * the SVG `<pattern>` component is left out (the views draw their own); `cellsPath` and
 * `toneMask` are new: they turn any tone function into dots, which is the engine's core idea.
 *
 * Static dithers without a canvas: a CSS mask for any element. `level` is the share of cells
 * inked, from 0 (none) to 1 (all).
 */

import { getThresholdMap, isInked, type DitherMatrix } from "./matrices";

/** CSS properties as a plain record, kebab-case names as in a stylesheet. */
export type Css = Record<string, string>;

/** One SVG path covering the cells `inked` says yes to, in cell units. Runs in a row merge. */
export const cellsPath = (
    width: number,
    height: number,
    inked: (x: number, y: number) => boolean,
): string => {
    let path = "";
    for (let y = 0; y < height; y += 1) {
        let start = -1;
        for (let x = 0; x <= width; x += 1) {
            const on = x < width && inked(x, y);
            if (on && start === -1) {
                start = x;
            } else if (!on && start !== -1) {
                path += `M${start} ${y}h${x - start}v1h${start - x}z`;
                start = -1;
            }
        }
    }
    return path;
};

const pathCache = new Map<string, string>();

/** One SVG path covering the inked cells of one matrix tile, in cell units. */
export const ditherPath = (level: number, matrix: DitherMatrix = "bayer4"): string => {
    const key = `${matrix}:${level}`;
    const cached = pathCache.get(key);
    if (cached !== undefined) return cached;
    const { size, thresholds } = getThresholdMap(matrix);
    const path = cellsPath(size, size, (x, y) => level > (thresholds[y * size + x] ?? 1));
    pathCache.set(key, path);
    return path;
};

/** A CSS `url("data:image/svg+xml,...")` of one path on a grid of `width` x `height` cells. */
export const svgUrl = (width: number, height: number, path: string, fill?: string): string => {
    const paint = fill === undefined ? "" : ` fill="${fill}"`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" shape-rendering="crispEdges"><path${paint} d="${path}"/></svg>`;
    return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
};

/** A CSS `mask-image` value: one matrix tile with the cells below `level` filled. */
export const ditherMask = (level: number, matrix: DitherMatrix = "bayer4"): string => {
    const { size } = getThresholdMap(matrix);
    return svgUrl(size, size, ditherPath(level, matrix));
};

/**
 * A mask of a whole picture: `tone(x, y)` is the tone, 0 to 1, of the cell at column x, row y
 * of a `cols` x `rows` grid. Cells above their threshold are inked. This is the same
 * tone-to-dots step the WebGL shader does per pixel, done once on the CPU.
 */
export const toneMask = (
    cols: number,
    rows: number,
    tone: (x: number, y: number) => number,
    matrix: DitherMatrix = "bayer4",
): string =>
    svgUrl(
        cols,
        rows,
        cellsPath(cols, rows, (x, y) => isInked(matrix, x, y, tone(x, y))),
    );

export const times = (cell: number | string, count: number) =>
    typeof cell === "number" ? `${cell * count}px` : `calc(${cell} * ${count})`;

/**
 * Styles that mask an element to one dither level, tiled at the cell size. Pair with a
 * background colour.
 */
export const ditherMaskStyle = (
    level: number,
    {
        matrix = "bayer4",
        cell = "var(--dither-cell)",
    }: { matrix?: DitherMatrix; cell?: number | string } = {},
): Css => {
    const { size } = getThresholdMap(matrix);
    const image = ditherMask(level, matrix);
    const tile = times(cell, size);
    return {
        "-webkit-mask-image": image,
        "-webkit-mask-repeat": "repeat",
        "-webkit-mask-size": tile,
        "mask-image": image,
        "mask-repeat": "repeat",
        "mask-size": tile,
    };
};
