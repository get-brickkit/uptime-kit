/**
 * Ported from dithercn (https://dithercn.dev, https://github.com/opencoredev/dithercn),
 * registry item "dither-core", file lib/dither/matrices.ts. MIT licensed, see ./LICENSE.
 * Changes: plain TypeScript; the 64x64 blue-noise map is left out (Bayer only).
 *
 * Threshold maps for ordered dithering. A cell is inked when the tone at that cell is above
 * its threshold, so a tone of 0.25 inks a quarter of the cells. Thresholds sit halfway between
 * steps, `(rank + 0.5) / cells`, so no tone ever lands exactly on one.
 */

export type DitherMatrix = "bayer2" | "bayer4" | "bayer8";

export interface ThresholdMap {
    /** Width and height in cells. The map tiles in both directions. */
    readonly size: number;
    /** Row-major thresholds in (0, 1). */
    readonly thresholds: Float32Array;
    /** Row-major ranks, 0 to `size * size - 1`. */
    readonly ranks: Uint8Array;
    /** Distinct thresholds, so `steps + 1` levels fill it from paper to ink. */
    readonly steps: number;
}

const fromRanks = (size: number, ranks: Uint8Array): ThresholdMap => {
    const steps = size * size;
    return {
        ranks,
        size,
        steps,
        thresholds: Float32Array.from(ranks, (rank) => (rank + 0.5) / steps),
    };
};

// Bayer ranks: interleave the bits of (x xor y) and y, least significant first, so each 2x2
// block of the previous size splits into four.
const bayerRanks = (size: number): Uint8Array => {
    const ranks = new Uint8Array(size * size);
    for (let y = 0; y < size; y += 1) {
        for (let x = 0; x < size; x += 1) {
            let rank = 0;
            for (let bit = 1; bit < size; bit *= 2) {
                const xBit = Math.floor(x / bit) % 2;
                const yBit = Math.floor(y / bit) % 2;
                rank = rank * 4 + 2 * ((xBit + yBit) % 2) + yBit;
            }
            ranks[y * size + x] = rank;
        }
    }
    return ranks;
};

export const BAYER_2: ThresholdMap = fromRanks(2, bayerRanks(2));
export const BAYER_4: ThresholdMap = fromRanks(4, bayerRanks(4));
export const BAYER_8: ThresholdMap = fromRanks(8, bayerRanks(8));

export const getThresholdMap = (matrix: DitherMatrix): ThresholdMap =>
    matrix === "bayer2" ? BAYER_2 : matrix === "bayer8" ? BAYER_8 : BAYER_4;

const wrap = (value: number, size: number) => ((Math.floor(value) % size) + size) % size;

/** The threshold in (0, 1) at cell (x, y). Coordinates wrap. */
export const thresholdAt = (matrix: DitherMatrix, x: number, y: number): number => {
    const map = getThresholdMap(matrix);
    return map.thresholds[wrap(y, map.size) * map.size + wrap(x, map.size)] ?? 0;
};

/** Whether a cell is inked for a tone in [0, 1]. */
export const isInked = (matrix: DitherMatrix, x: number, y: number, tone: number): boolean =>
    tone > thresholdAt(matrix, x, y);
