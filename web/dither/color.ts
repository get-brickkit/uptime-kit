/**
 * Ported from dithercn (https://dithercn.dev, https://github.com/opencoredev/dithercn),
 * registry items "dither-core": lib/dither/tokens.ts (cssColor) and lib/dither/color.ts
 * (resolveColor, readDitherCell). MIT licensed, see ./LICENSE.
 * Changes: plain TypeScript, no React hook; the named palette (blue, green, ...) is left out,
 * colours are CSS values or custom property names such as `--dither-ink`.
 */

/** A colour as red, green, blue and alpha, each in [0, 1]. */
export type Rgba = readonly [number, number, number, number];

/** A CSS colour for a value: `"--dither-ink"` becomes `"var(--dither-ink)"`, anything else passes through. */
export const cssColor = (value: string): string =>
    value.startsWith("--") ? `var(${value})` : value;

const DEFAULT_CELL = 3;

let probe: CanvasRenderingContext2D | null = null;

const getProbe = () => {
    if (!probe) {
        const canvas = document.createElement("canvas");
        canvas.width = 1;
        canvas.height = 1;
        probe = canvas.getContext("2d", { willReadFrequently: true });
    }
    return probe;
};

/**
 * Resolve a colour to sRGB. CSS variables resolve in the context of `el` (the document root by
 * default). Any format the browser understands works, including oklch and color-mix, because
 * the colour is painted into a 1x1 canvas and read back.
 */
export const resolveColor = (value: string, el?: Element | null): Rgba => {
    const host = el ?? document.documentElement;
    const span = document.createElement("span");
    span.style.color = cssColor(value);
    span.style.display = "none";
    host.append(span);
    const { color } = getComputedStyle(span);
    span.remove();

    const context = getProbe();
    if (!context) return [0, 0, 0, 1];
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    const [r = 0, g = 0, b = 0, a = 0] = context.getImageData(0, 0, 1, 1).data;
    return [r / 255, g / 255, b / 255, a / 255];
};

/** The dither cell size in CSS pixels, read from `--dither-cell` on `el`. */
export const readDitherCell = (el?: Element | null): number => {
    const host = el ?? document.documentElement;
    const value = Number.parseFloat(getComputedStyle(host).getPropertyValue("--dither-cell"));
    return Number.isFinite(value) && value > 0 ? value : DEFAULT_CELL;
};
