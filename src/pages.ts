import { createHmac, timingSafeEqual } from "node:crypto";

/** What a status page owner may set on the page itself, and what is done to it before the public sees it. */

export const MAX_CSS_BYTES = 10 * 1024;
export const MAX_FOOTER = 500;
/** An https address with no spaces, or empty for none. */
export const LOGO_PATTERN = "^(https://[^\\s\"'<>\\\\]{1,1980})?$";

/**
 * Custom CSS made safe to put in a `<style>` on the public page. It cannot close the element, and it cannot pull in
 * anything from another site: `@import` is dropped and `url()` of a remote address is made empty. Backslash escapes are
 * removed first, because CSS reads `@\69mport` as `@import`; this means `content: "\201C"` style escapes do not work.
 * shortcut: this is a filter, not a CSS parser, so exotic remote loads (image-set strings) are cut by name; upgrade to a CSP if pages are not the owner's own.
 */
export const safeCss = (css: string): string =>
    css
        .replace(/\\[0-9a-f]{1,6}\s?/gi, "")
        .replaceAll("\\", "")
        .replace(/<\/?\s*style/gi, "")
        .replace(/@import\b[^;]*;?/gi, "")
        .replace(/url\(\s*(['"]?)\s*(?:https?:|\/\/)[^)]*\)/gi, "url()")
        .replace(/(?:-webkit-)?image-set\(/gi, "not-image-set(");

/** What a password unlocks a page for. */
export const UNLOCK_TTL_MS = 12 * 60 * 60 * 1000;

const sign = (secret: string, page: { id: string; passwordHash: string }, exp: number) =>
    createHmac("sha256", secret)
        .update(`unlock\0${page.id}\0${exp}\0${page.passwordHash}`)
        .digest("base64url");

/** A token that says the holder knew the page's password: it dies with the time limit, and with a new password. */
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
    const want = Buffer.from(sign(secret, page, Number(exp)));
    const got = Buffer.from(mac);
    return want.length === got.length && timingSafeEqual(want, got);
};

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
}

/** RSS 2.0 of what a page says about itself: its posts and incidents, newest first. */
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
            `<item><title>${xml(i.title)}</title><link>${xml(page.link)}</link><guid isPermaLink="false">${xml(i.id)}</guid><pubDate>${new Date(i.at).toUTCString()}</pubDate><description>${xml(i.body)}</description></item>`,
    )
    .join("\n")}
</channel></rss>
`;

/** argon2id at the minimum OWASP recommends (19 MiB, 2 passes): a page password is looked up at most a few times a minute. */
export const PASSWORD_COST = { algorithm: "argon2id", memoryCost: 19_456, timeCost: 2 } as const;
