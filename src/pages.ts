import { createHmac, timingSafeEqual } from "node:crypto";

export const MAX_CSS_BYTES = 10 * 1024;
export const MAX_FOOTER = 500;
export const LOGO_PATTERN = "^(https://[^\\s\"'<>\\\\]{1,1980})?$";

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

export const UNLOCK_TTL_MS = 12 * 60 * 60 * 1000;

const sign = (secret: string, page: { id: string; passwordHash: string }, exp: number) =>
    createHmac("sha256", secret)
        .update(`unlock\0${page.id}\0${exp}\0${page.passwordHash}`)
        .digest("base64url");

export const unlockToken = (
    secret: string,
    page: { id: string; passwordHash: string },
    now = Date.now(),
) => {
    const exp = now + UNLOCK_TTL_MS;
    return `${exp}.${sign(secret, page, exp)}`;
};

export const unlocked = (
    secret: string,
    page: { id: string; passwordHash: string },
    token: string | undefined,
    now = Date.now(),
) => {
    const [exp, mac] = (token ?? "").split(".");
    if (!exp || !mac || !(Number(exp) > now)) return false;
    return sameText(sign(secret, page, Number(exp)), mac);
};

export const sameText = (a: string, b: string) => {
    const [x, y] = [Buffer.from(a), Buffer.from(b)];
    return x.length === y.length && timingSafeEqual(x, y);
};

/** The public address of a status page: its own domain once that is verified. */
export const pageLink = (
    baseURL: string,
    page: { slug: string; domain: string | null; domainVerifiedAt: number | null },
) =>
    page.domain && page.domainVerifiedAt
        ? `https://${page.domain}`
        : `${baseURL}/status/${page.slug}`;

export const xml = (text: string) =>
    text.replace(
        /[<>&'"]/g,
        (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[c]!,
    );

export interface FeedItem {
    id: string;
    title: string;
    body: string;
    at: number;
    /** The item's own address, when it has one; the page's otherwise. */
    link?: string;
}

export const rssFeed = (
    page: { title: string; description: string; link: string },
    items: FeedItem[],
) =>
    `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
<title>${xml(page.title)}</title>
<link>${xml(page.link)}</link>
<description>${xml(page.description || page.title)}</description>
${items
    .map(
        (i) =>
            `<item><title>${xml(i.title)}</title><link>${xml(i.link ?? page.link)}</link><guid isPermaLink="false">${xml(i.id)}</guid><pubDate>${new Date(i.at).toUTCString()}</pubDate><description>${xml(i.body)}</description></item>`,
    )
    .join("\n")}
</channel></rss>
`;

/** argon2id at the minimum OWASP recommends (19 MiB, 2 passes): a page password is looked up at most a few times a minute. */
export const PASSWORD_COST = { algorithm: "argon2id", memoryCost: 19_456, timeCost: 2 } as const;
