// The page is drawn in the browser, so without this every address would share one title and one link preview.
// Each public page gets its own HTML file with its own head, and the sitemap lists them all.
import { rssFeed } from "../src/pages";
import { RELEASES } from "../web/changelog";
import { DEPLOYS } from "../web/deploy";
import { DOCS } from "../web/docs";
import { GUIDES } from "../web/guides";
import { renderMarkdown } from "../web/markdown";
import { CHANNEL_KINDS } from "../web/shared/channel-kinds";

const ORIGIN = "https://wakebird.dev";
const FEED = "/changelog.xml";
const shell = await Bun.file("dist/index.html").text();
if (shell.includes('rel="canonical"'))
    throw new Error("dist is from an earlier run: build it again first");
const HOME = `Know when your site is down before your users do. A free, self-hosted uptime monitor with alerts on ${CHANNEL_KINDS.length} channels, status pages and an MCP server for AI agents.`;

const pages = [
    { path: "/", title: "Wakebird: know when your site is down", description: HOME },
    {
        path: "/docs",
        title: "Docs · Wakebird",
        description:
            "How to monitor sites, APIs and servers, get alerted, publish a status page and run Wakebird yourself.",
    },
    ...DOCS.map((d) => ({
        path: `/docs/${d.slug}`,
        title: `${d.title} · Wakebird Docs`,
        description: d.summary,
    })),
    {
        path: "/guides",
        title: "Switch to Wakebird · Wakebird",
        description:
            "Move your monitors, alerts and status pages to Wakebird from Uptime Kuma, Gatus or Checkmate.",
    },
    ...GUIDES.map((g) => ({
        path: `/guides/${g.slug}`,
        title: `Switch from ${g.name} · Wakebird`,
        description: g.summary,
    })),
    {
        path: "/guides/self-hosting",
        title: "Self-host Wakebird · Wakebird",
        description:
            "Run Wakebird on a server or platform you choose. Your monitors, history and accounts stay with you.",
    },
    ...DEPLOYS.map((d) => ({
        path: `/guides/deploy-${d.slug}`,
        title: `${d.title} · Wakebird`,
        description: d.summary,
    })),
    {
        path: "/demo",
        title: "Sample status page · Wakebird",
        description: "What your customers see: a sample public status page made with Wakebird.",
    },
    {
        path: "/changelog",
        title: "Changelog · Wakebird",
        description: "What is new in each release of Wakebird, and what to do before you upgrade.",
    },
];

const swap = (html: string, from: RegExp, to: string) => {
    if (!from.test(html)) throw new Error(`dist/index.html has nothing that matches ${from}`);
    return html.replace(from, () => to);
};

for (const { path, title, description } of pages) {
    const t = Bun.escapeHTML(title);
    const d = Bun.escapeHTML(description);
    const url = `${ORIGIN}${path}`;
    const head = `<link rel="canonical" href="${url}" />
    <meta property="og:type" content="website" />
    <meta property="og:site_name" content="Wakebird" />
    <meta property="og:title" content="${t}" />
    <meta property="og:description" content="${d}" />
    <meta property="og:url" content="${url}" />
    <meta property="og:image" content="${ORIGIN}/og.png" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta property="og:image:alt" content="Wakebird, free on your own server" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:creator" content="@chandra_7852" />${
        path === "/changelog"
            ? `
    <link rel="alternate" type="application/rss+xml" title="Wakebird changelog" href="${FEED}" />`
            : ""
    }
  </head>`;
    let html = swap(shell, /<title>[^<]*<\/title>/, `<title>${t}</title>`);
    html = swap(
        html,
        /<meta\s+name="description"[^>]*>/,
        `<meta name="description" content="${d}" />`,
    );
    html = swap(html, /<\/head>/, head);
    await Bun.write(path === "/" ? "dist/index.html" : `dist${path}.html`, html);
}

// A feed reader has no page to resolve a relative link against, and no use for a copy button.
const releases = RELEASES.map((r) => {
    if (!r.date) throw new Error(`CHANGELOG.md has no date for ${r.version}`);
    const link = `${ORIGIN}/changelog#${r.version}`;
    const body = renderMarkdown(r.notes)
        .replace(/<div class="code-head">.*?<\/div>/g, "")
        .replaceAll('href="/', `href="${ORIGIN}/`)
        .replaceAll('href="#', `href="${ORIGIN}/changelog#`);
    return { id: link, link, title: `Wakebird ${r.version}`, body, at: Date.parse(r.date) };
});
await Bun.write(
    `dist${FEED}`,
    rssFeed(
        {
            title: "Wakebird changelog",
            description: "What is new in each release of Wakebird.",
            link: `${ORIGIN}/changelog`,
        },
        releases,
    ),
);
await Bun.write("dist/og.png", Bun.file("site/og.png"));
await Bun.write("dist/robots.txt", `User-agent: *\nAllow: /\n\nSitemap: ${ORIGIN}/sitemap.xml\n`);
await Bun.write(
    "dist/sitemap.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${pages.map((p) => `  <url><loc>${ORIGIN}${p.path}</loc></url>`).join("\n")}
</urlset>
`,
);
console.log(`${pages.length} pages with their own head, and the sitemap`);
