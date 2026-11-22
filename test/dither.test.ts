import { describe, expect, it } from "bun:test";
import { ditherRamp, fillStyle } from "../web/dither/fill";
import {
    BAYER_2,
    BAYER_4,
    BAYER_8,
    isInked,
    thresholdAt,
    type DitherMatrix,
} from "../web/dither/matrices";
import {
    cellsPath,
    ditherMask,
    ditherMaskStyle,
    ditherPath,
    toneMask,
} from "../web/dither/pattern";

const MATRICES: DitherMatrix[] = ["bayer2", "bayer4", "bayer8"];

/** How many cells of one tile are inked for a tone. */
const inkedCells = (matrix: DitherMatrix, size: number, tone: number) => {
    let count = 0;
    for (let y = 0; y < size; y++)
        for (let x = 0; x < size; x++) if (isInked(matrix, x, y, tone)) count++;
    return count;
};

describe("threshold matrices", () => {
    it("rank every cell once, from 0 to size squared minus one", () => {
        for (const map of [BAYER_2, BAYER_4, BAYER_8]) {
            expect(Array.from(map.ranks).toSorted((a, b) => a - b)).toEqual(
                Array.from({ length: map.size * map.size }, (_, i) => i),
            );
        }
    });

    it("match the classic Bayer layout", () => {
        expect(Array.from(BAYER_2.ranks)).toEqual([0, 2, 3, 1]);
        expect(Array.from(BAYER_4.ranks.slice(0, 4))).toEqual([0, 8, 2, 10]);
    });

    it("keep every threshold strictly between 0 and 1", () => {
        for (const map of [BAYER_2, BAYER_4, BAYER_8])
            for (const t of map.thresholds) {
                expect(t).toBeGreaterThan(0);
                expect(t).toBeLessThan(1);
            }
    });

    it("wrap coordinates in both directions", () => {
        expect(thresholdAt("bayer4", 4, 0)).toBe(thresholdAt("bayer4", 0, 0));
        expect(thresholdAt("bayer4", -1, -1)).toBe(thresholdAt("bayer4", 3, 3));
    });
});

describe("tone to dots", () => {
    it("inks nothing at tone 0 and everything at tone 1", () => {
        for (const m of MATRICES) {
            const size = m === "bayer2" ? 2 : m === "bayer4" ? 4 : 8;
            expect(inkedCells(m, size, 0)).toBe(0);
            expect(inkedCells(m, size, 1)).toBe(size * size);
        }
    });

    it("inks the share of cells the tone asks for", () => {
        expect(inkedCells("bayer4", 4, 0.25)).toBe(4);
        expect(inkedCells("bayer4", 4, 0.5)).toBe(8);
        expect(inkedCells("bayer8", 8, 0.5)).toBe(32);
    });

    it("only adds cells as the tone rises, so a darker tone keeps every dot of a lighter one", () => {
        for (let level = 0; level < 16; level++)
            for (let y = 0; y < 4; y++)
                for (let x = 0; x < 4; x++)
                    if (isInked("bayer4", x, y, level / 16))
                        expect(isInked("bayer4", x, y, (level + 1) / 16)).toBe(true);
    });
});

describe("static masks", () => {
    it("draws a path of merged runs for a level", () => {
        expect(ditherPath(0)).toBe("");
        expect(ditherPath(1)).toBe("M0 0h4v1h-4zM0 1h4v1h-4zM0 2h4v1h-4zM0 3h4v1h-4z");
        expect(ditherPath(0.25)).toBe("M0 0h1v1h-1zM2 0h1v1h-1zM0 2h1v1h-1zM2 2h1v1h-1z");
    });

    it("wraps the path in an svg data url", () => {
        const mask = ditherMask(0.5);
        expect(mask.startsWith('url("data:image/svg+xml,')).toBe(true);
        expect(decodeURIComponent(mask)).toContain('viewBox="0 0 4 4"');
    });

    it("tiles a mask at the cell size, as a number of pixels or a CSS length", () => {
        expect(ditherMaskStyle(0.5, { cell: 2 })["mask-size"]).toBe("8px");
        expect(ditherMaskStyle(0.5)["mask-size"]).toBe("calc(var(--dither-cell) * 4)");
    });

    it("turns any tone function into cells", () => {
        // A diagonal ramp: the bottom-right cells are denser than the top-left ones.
        const path = cellsPath(8, 8, (x, y) => isInked("bayer4", x, y, (x + y) / 14));
        const cells = (path.match(/M/g) ?? []).length;
        expect(cells).toBeGreaterThan(0);
        expect(decodeURIComponent(toneMask(8, 8, () => 0))).not.toContain("M");
        expect(decodeURIComponent(toneMask(8, 8, () => 1))).toContain("h8v1h-8z");
    });
});

describe("fills", () => {
    it("paints solid as a colour alone", () => {
        expect(fillStyle("solid", { color: "red" })).toEqual({ "background-color": "red" });
    });

    it("masks every textured fill", () => {
        for (const variant of ["gradient", "dotted", "hatched"] as const)
            expect(fillStyle(variant)["mask-image"]).toContain("data:image/svg+xml");
    });

    it("keeps the five status textures apart", () => {
        const sheet = [
            fillStyle("gradient", { edge: "bottom", length: 10, to: 0.5 }),
            ditherMaskStyle(0.5),
            fillStyle("solid"),
            fillStyle("hatched"),
            fillStyle("dotted"),
        ].map((css) => JSON.stringify(css));
        expect(new Set(sheet).size).toBe(5);
    });

    it("builds a ramp that is densest at its edge", () => {
        const ramp = ditherRamp({ edge: "bottom", from: 1, length: 12, to: 0 });
        const rows = Array.from({ length: ramp.height }, (_, y) =>
            (ramp.path.match(new RegExp(`M(\\d+) ${y}h(\\d+)`, "g")) ?? []).reduce(
                (n, run) => n + Number(/h(\d+)/.exec(run)![1]),
                0,
            ),
        );
        expect(rows.at(-1)!).toBeGreaterThan(rows[0]!);
        expect(rows[0]!).toBeLessThanOrEqual(1);
    });
});
