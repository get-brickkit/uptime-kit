import type { Html } from "foldkit/html";
import { GUIDES, guideBySlug, guideMarkdown } from "../guides";
import { renderMarkdown } from "../markdown";
import { SESSION, type Model } from "../model";
import { DEPLOYS, deployBySlug } from "../deploy";
import { SELF_HOST_MD } from "../self-hosting";
import { marketingBar, notFound, siteFooter } from "./site";
import { link, type H } from "./ui";

/** The landing page's frame: side lines from bar to footer, one section per band. */
export const page = (h: H, model: Model, sections: readonly Html[]): Html =>
    h.div(
        [h.Class("site dark guide-page")],
        [marketingBar(h, model), h.main([h.Id("main"), h.Class("lp")], sections), siteFooter(h)],
    );

const band = (h: H, content: readonly Html[]): Html =>
    h.section([h.Class("guide-band")], [h.div([h.Class("guide-inner")], content)]);

const body = (h: H, markdown: string): Html =>
    band(h, [h.article([h.Class("prose guide-prose"), h.InnerHTML(renderMarkdown(markdown))], [])]);

const indexCard = (h: H, href: string, title: string, summary: string): Html =>
    h.li(
        [],
        [link(h, href, h.span([], [h.strong([], [title]), h.span([h.Class("muted")], [summary])]))],
    );

export const guideIndex = (h: H, model: Model): Html =>
    page(h, model, [
        band(h, [
            h.header(
                [],
                [
                    h.h1([], ["Switch to Uptime Kit"]),
                    h.p(
                        [h.Class("lede")],
                        [
                            "Bring your monitors, alerts and status pages from the tool you use now. Each guide says what carries over, what does not, and how to export.",
                        ],
                    ),
                ],
            ),
        ]),
        band(h, [
            h.ul(
                [h.Class("guide-index")],
                [
                    ...GUIDES.map((g) =>
                        indexCard(h, `/guides/${g.slug}`, `From ${g.name}`, g.summary),
                    ),
                    indexCard(
                        h,
                        `/guides/${SELF_HOST_SLUG}`,
                        "Self-host Uptime Kit",
                        "Run it on your own server or on Coolify, Dokploy, Openship, Railway or Render: setup, mail, backups.",
                    ),
                ],
            ),
        ]),
    ]);

export const SELF_HOST_SLUG = "self-hosting";
export const DEPLOY_PREFIX = "deploy-";

export const guideHead = (h: H, title: string, lede: string, cta: readonly Html[] = []): Html =>
    band(h, [
        h.header(
            [],
            [
                h.p([h.Class("lp-label mono")], [link(h, "/guides", "Guides")]),
                h.h1([], [title]),
                h.p([h.Class("lede")], [lede]),
                ...(cta.length ? [h.div([h.Class("cta-row")], cta)] : []),
            ],
        ),
    ]);

export const guide = (h: H, model: Model, slug: string): Html => {
    if (slug === SELF_HOST_SLUG)
        return page(h, model, [
            guideHead(
                h,
                "Self-host Uptime Kit",
                "Run Uptime Kit on a server or platform you choose. Your monitors, history and accounts stay with you, and you can watch addresses on your own network.",
            ),
            band(h, [
                h.h2([h.Class("guide-band-title")], ["Pick where to run it"]),
                h.ul(
                    [h.Class("guide-index platforms")],
                    DEPLOYS.map((d) =>
                        indexCard(h, `/guides/${DEPLOY_PREFIX}${d.slug}`, d.name, d.summary),
                    ),
                ),
                h.p(
                    [h.Class("muted")],
                    [
                        "Vercel, Netlify and Cloudflare are not supported: their functions run only while a request is open, so nothing would run the checks.",
                    ],
                ),
            ]),
            body(h, SELF_HOST_MD),
        ]);
    const d = slug.startsWith(DEPLOY_PREFIX)
        ? deployBySlug(slug.slice(DEPLOY_PREFIX.length))
        : undefined;
    if (d)
        return page(h, model, [
            guideHead(h, d.title, d.summary, [
                ...(d.button ? [link(h, d.button.href, d.button.label, "btn primary")] : []),
                link(
                    h,
                    `/guides/${SELF_HOST_SLUG}`,
                    "Other ways to run it",
                    d.button ? "btn secondary" : "btn primary",
                ),
            ]),
            body(h, d.md),
        ]);
    const g = guideBySlug(slug);
    if (!g) return notFound(h, `/guides/${slug}`);
    return page(h, model, [
        guideHead(
            h,
            `Move from ${g.name} to Uptime Kit`,
            g.summary,
            model.session === SESSION.SignedIn
                ? [link(h, "/import", "Open the import page", "btn primary")]
                : [
                      link(h, "/guides/self-hosting", "Self-host it", "btn primary"),
                      link(h, "/import", "Open the import page", "btn secondary"),
                  ],
        ),
        body(h, guideMarkdown(g)),
    ]);
};
