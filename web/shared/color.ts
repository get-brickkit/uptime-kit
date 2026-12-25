/** A colour as a person or an agent may set it: six hex digits, or empty for none. */
export const HEX_PATTERN = "^(#[0-9a-fA-F]{6})?$";

export const isHex = (value: string): boolean => /^#[0-9a-fA-F]{6}$/.test(value);

type Rgb = readonly [number, number, number];

const linear = (hex: string): Rgb =>
    [1, 3, 5].map((at) => {
        const c = parseInt(hex.slice(at, at + 2), 16) / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }) as unknown as Rgb;

const luminance = (hex: string) => {
    const [r, g, b] = linear(hex);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

/** The WCAG contrast ratio of two colours. */
export const contrast = (a: string, b: string): number => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
    return (hi + 0.05) / (lo + 0.05);
};

/** Black or white, whichever reads better on this colour. One of them is always 4.5:1 or more. */
export const onColor = (hex: string): string =>
    contrast(hex, "#ffffff") >= contrast(hex, "#000000") ? "#ffffff" : "#000000";

// Machado, Oliveira and Fernandes (2009): what each kind of colour blindness sees, in linear RGB.
const VISION: readonly (readonly Rgb[])[] = [
    [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
    ],
    [
        [0.152286, 1.052583, -0.204868],
        [0.114503, 0.786281, 0.099216],
        [-0.003882, -0.048116, 1.051998],
    ],
    [
        [0.367322, 0.860646, -0.227968],
        [0.280085, 0.672501, 0.047413],
        [-0.01182, 0.04294, 0.968881],
    ],
    [
        [1.255528, -0.076749, -0.178779],
        [-0.078411, 0.930809, 0.147602],
        [0.004733, 0.691367, 0.3039],
    ],
];

const oklab = ([r, g, b]: Rgb): Rgb => {
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [
        0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
        1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
        0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
    ];
};

/** Whether people read this colour as a warning at a glance: red, pink, orange, amber or yellow. */
export const warm = (hex: string): boolean => {
    const [, a, b] = oklab(linear(hex));
    const hue = (Math.atan2(b, a) * 180) / Math.PI;
    return Math.hypot(a, b) > 0.07 && hue > -10 && hue < 115;
};

/** How far apart two colours look, to the eye that finds them closest: full vision or any of the three kinds of colour blindness. */
export const difference = (a: string, b: string): number =>
    Math.min(
        ...VISION.map((matrix) => {
            const seen = (hex: string) => {
                const rgb = linear(hex);
                return oklab(
                    matrix.map((row) =>
                        Math.min(
                            1,
                            Math.max(0, row[0] * rgb[0] + row[1] * rgb[1] + row[2] * rgb[2]),
                        ),
                    ) as unknown as Rgb,
                );
            };
            const [x, y] = [seen(a), seen(b)];
            return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]) * 100;
        }),
    );
