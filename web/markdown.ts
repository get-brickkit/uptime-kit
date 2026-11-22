import { Marked } from "marked";

const escapeHtml = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Our own static text, but raw HTML in it is shown as text, never passed through. */
const marked = new Marked({
    gfm: true,
    renderer: {
        html: ({ text }) => escapeHtml(text),
        code: ({ text, lang }) => {
            const label = (lang ?? "").split(/\s/)[0] || "text";
            return `<div class="code not-prose"><div class="code-head"><span>${escapeHtml(label)}</span><button type="button" class="code-copy" data-copy-code aria-live="polite">Copy</button></div><pre tabindex="0"><code>${escapeHtml(text)}</code></pre></div>`;
        },
    },
});

/** Wide tables scroll inside their own box, not the page. Code is escaped, so these tags are real tables. */
export const renderMarkdown = (source: string): string =>
    marked
        .parse(source, { async: false })
        .replaceAll("<table>", '<div class="table-wrap"><table>')
        .replaceAll("</table>", "</table></div>");
