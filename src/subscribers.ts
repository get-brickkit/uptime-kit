import { createHmac } from "node:crypto";
import { domainToASCII } from "node:url";
import type { Mail } from "./notify";
import { sameText, xml } from "./pages";

export const CONFIRM_TTL_MS = 48 * 60 * 60 * 1000;
export const RESEND_MS = 10 * 60 * 1000;
/** Confirmation mails one pending address gets before it has to wait out `CONFIRM_TTL_MS`. */
export const CONFIRM_MAILS = 3;

/** No spaces, control characters or the punctuation that makes one address field name several. */
const ADDRESS =
    /^[^\s\p{C}<>()[\]\\,;:"@]{1,64}@(?:[^\s\p{C}<>()[\]\\,;:"@.]+\.)+[^\s\p{C}<>()[\]\\,;:"@.]{2,}$/u;

export function normalizeEmail(raw: string): string | null {
    const [local, domain, extra] = raw.trim().normalize("NFC").toLowerCase().split("@");
    // `domainToASCII` reads a URL host: it would cut at these, or decode them, into another domain.
    if (!local || !domain || extra !== undefined || /[\s\p{C}%/?#]/u.test(domain)) return null;
    // The form the mail goes to, however the domain was typed (full-width and styled letters too).
    const email = `${local}@${domainToASCII(domain)}`;
    return email.length <= 254 && ADDRESS.test(email) ? email : null;
}

export const oneLine = (text: string) => text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim();

const mac = (secret: string, ...parts: (string | number)[]) =>
    createHmac("sha256", secret)
        .update(["subscriber", ...parts].join("\0"))
        .digest("base64url");

export const confirmToken = (secret: string, id: string, now = Date.now()) => {
    const exp = now + CONFIRM_TTL_MS;
    return `${id}.${exp}.${mac(secret, "confirm", id, exp)}`;
};

export const readConfirmToken = (secret: string, token: string, now = Date.now()) => {
    const [id, exp, given, extra] = token.split(".");
    if (!id || !exp || !given || extra !== undefined || !(Number(exp) > now)) return null;
    return sameText(mac(secret, "confirm", id, exp), given) ? id : null;
};

export const unsubscribeToken = (secret: string, id: string) =>
    `${id}.${mac(secret, "unsubscribe", id)}`;

export const readUnsubscribeToken = (secret: string, token: string) => {
    const [id, given, extra] = token.split(".");
    if (!id || !given || extra !== undefined) return null;
    return sameText(mac(secret, "unsubscribe", id), given) ? id : null;
};

export interface Update {
    title: string;
    detail: string;
    /** Set on an outage mail, so it is checked against the page again when it is sent. */
    monitorId?: string;
}

/** The mail to one subscriber: the confirmation when `update` is null. A locked page tells nothing but its title. */
export function subscriberMail(input: {
    to: string;
    id: string;
    secret: string;
    baseURL: string;
    page: { title: string; link: string; locked: boolean };
    update: Update | null;
}): Mail {
    const { to, id, secret, baseURL, page, update } = input;
    const title = oneLine(page.title);
    const at = (what: string, token: string) => `${baseURL}/subscription/${what}?token=${token}`;
    const unsubscribe = at("unsubscribe", unsubscribeToken(secret, id));
    const [subject, body] =
        update === null
            ? [
                  `Confirm updates from ${title}`,
                  `Someone, we hope you, asked for email updates from ${title} at this address.\n\nTo confirm, open this link within 48 hours and press Confirm:\n${at("confirm", confirmToken(secret, id))}\n\nIf you did not ask, ignore this mail. You get no updates unless you confirm.`,
              ]
            : page.locked
              ? [`${title}: there is an update`, `There is an update on ${title}.`]
              : [
                    `${title}: ${oneLine(update.title)}`,
                    [title, oneLine(update.title), update.detail].filter(Boolean).join("\n\n"),
                ];
    return {
        to,
        once: true,
        subject,
        text: `${body}\n\nStatus page: ${page.link}\nUnsubscribe: ${unsubscribe}\n`,
        headers: {
            "List-Unsubscribe": `<${unsubscribe}>`,
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        },
    };
}

/** The page behind a link in a mail. Plain HTML: it has to work without scripts. */
export function subscriptionPage(view: {
    heading: string;
    text: string;
    button?: string;
    link?: string;
}): string {
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${xml(view.heading)}</title>
<style>
:root{color-scheme:light dark;--bg:#f5f4ef;--surface:#fff;--ink:#15171c;--muted:#5d6370;--line:#e4e1d8;--on-ink:#fff}
@media (prefers-color-scheme:dark){:root{--bg:#0e1013;--surface:#16191f;--ink:#eceef2;--muted:#9aa1ae;--line:#272c35;--on-ink:#0e1013}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:16px;background:var(--bg);color:var(--ink);font:16px/1.5 "Geist",ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{width:100%;max-width:420px;padding:24px;background:var(--surface);border:1px solid var(--line);border-radius:6px;overflow-wrap:anywhere}
h1{margin:0 0 8px;font-size:20px}
p{margin:0 0 16px;color:var(--muted)}
p:last-child{margin:0}
form:last-child button{margin-bottom:0}
button{width:100%;height:40px;margin-bottom:16px;font:inherit;font-weight:500;color:var(--on-ink);background:var(--ink);border:0;border-radius:4px;cursor:pointer}
a{color:inherit}
</style>
</head>
<body>
<main>
<h1>${xml(view.heading)}</h1>
<p>${xml(view.text)}</p>
${view.button ? `<form method="post"><button type="submit">${xml(view.button)}</button></form>` : ""}
${view.link ? `<p><a href="${xml(view.link)}">Go to the status page</a></p>` : ""}
</main>
</body>
</html>
`;
}
