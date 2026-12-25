/**
 * The static dithers this app uses, as one stylesheet built from the ported engine
 * (matrices, `fillStyle`, `ditherMaskStyle`, `toneMask`). Built once at start-up and put in a
 * `<style>` by `installDitherSheet`, so views name a class (`k-down`) instead of carrying a
 * mask data URL on every bar. Layout and colour live in web/style.css; this file only holds the
 * masks and the literal colours a mask image cannot take from a CSS variable.
 *
 * Built on dithercn (https://dithercn.dev, MIT, see ./LICENSE).
 */

import { fillStyle } from "./fill";
import { ditherMaskStyle, toneMask, type Css } from "./pattern";

const css = (props: Css) =>
    Object.entries(props)
        .map(([key, value]) => `${key}:${value}`)
        .join(";");

const rule = (selector: string, props: Css) => `${selector}{${css(props)}}`;

/** The cell of a bar, a step finer than the page's `--dither-cell`, so narrow bars still show a pattern. */
const BAR = "var(--dither-bar-cell, 2px)";
const TONE = "var(--c, var(--idle))";

/**
 * Five statuses, five textures, so colour is never the only signal:
 * up thins upward from a dense base, warn is a checkerboard, down is solid, maintenance is
 * hatched and no data is dotted.
 */
const KINDS: Record<string, Css> = {
    "k-up": fillStyle("gradient", {
        cell: BAR,
        color: TONE,
        edge: "bottom",
        from: 1,
        length: 10,
        to: 8 / 16,
    }),
    "k-warn": { "background-color": TONE, ...ditherMaskStyle(8 / 16, { cell: BAR }) },
    "k-down": fillStyle("solid", { color: TONE }),
    "k-maint": fillStyle("hatched", { cell: BAR, color: TONE }),
    "k-none": fillStyle("dotted", { cell: BAR, color: TONE }),
};

/** A lit sphere, drawn once as dots: the tone of each cell of a 28 x 28 grid. */
const orb = () => {
    const n = 28;
    return toneMask(n, n, (x, y) => {
        const dx = (x + 0.5 - n / 2) / (n / 2);
        const dy = (y + 0.5 - n / 2) / (n / 2);
        const r = Math.hypot(dx, dy);
        if (r > 1) return 0;
        const light = Math.max(0, 1 - Math.hypot(dx + 0.4, dy + 0.4) / 1.5);
        return r > 0.92 ? 0.55 : 0.12 + 0.88 * light;
    });
};

export const ditherSheet = (): string => {
    const sphere = orb();
    const bandEdge = fillStyle("gradient", {
        cell: "var(--dither-cell)",
        color: TONE,
        edge: "top",
        from: 1,
        length: 20,
        to: 0,
    });
    const rightEdge = fillStyle("gradient", {
        cell: "var(--dither-cell)",
        color: TONE,
        edge: "right",
        from: 1,
        length: 28,
        to: 0,
    });
    const chartArea = fillStyle("gradient", {
        cell: BAR,
        color: "var(--accent)",
        edge: "top",
        from: 9 / 16,
        length: 100,
        to: 1 / 16,
    });
    const loaderHead = fillStyle("gradient", {
        cell: BAR,
        color: "var(--accent)",
        edge: "right",
        from: 1,
        length: 24,
        to: 0,
    });
    return [
        ...Object.entries(KINDS).map(([name, props]) => rule(`.${name}`, props)),
        rule(".pub-band", bandEdge),
        rule(".hero::after", rightEdge),
        rule(".chart-area", chartArea),
        rule(".loader-bar::after", loaderHead),
        rule(".loader-bar::before", {
            "background-color": "var(--idle)",
            ...ditherMaskStyle(3 / 16, { cell: BAR }),
        }),
        rule(".empty::before", {
            "background-color": "var(--dither-ink)",
            "-webkit-mask-image": sphere,
            "mask-image": sphere,
        }),
    ].join("\n");
};

/** Put the sheet in the page once. */
export const installDitherSheet = (): void => {
    if (document.getElementById("dither-sheet")) return;
    const style = document.createElement("style");
    style.id = "dither-sheet";
    style.textContent = ditherSheet();
    document.head.append(style);
};
