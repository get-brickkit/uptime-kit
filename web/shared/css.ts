// Browsers skip tabs and line breaks inside an address, and close one that is still open at the end.
const GAP = "[\\0-\\x20]*";
const REMOTE_URL = new RegExp(
    `url\\(${GAP}(?:['"]${GAP})?(?:${["h", "t", "t", "p", `(?:s${GAP})?:`].join(GAP)}|/${GAP}/)[^)]*\\)?`,
    "gi",
);

// A removed part leaves a space, so that the text on its two sides cannot join into the same thing again.
export const safeCss = (css: string): string =>
    css
        .replace(/\\[0-9a-f]{1,6}\s?/gi, "")
        .replaceAll("\\", "")
        .replace(/<\/?\s*style/gi, " ")
        .replace(/@import\b[^;]*;?/gi, " ")
        .replace(REMOTE_URL, "url()")
        .replace(/(?:-webkit-)?image-set\(/gi, "not-image-set(");
