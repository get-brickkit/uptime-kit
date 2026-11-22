import type { Html } from "foldkit/html";
import { DOCS, docBySlug } from "../docs";
import { renderMarkdown } from "../markdown";
import type { Model } from "../model";
import { page } from "./guides";
import { notFound } from "./site";
import { link, type H } from "./ui";

/** The page list: a sidebar beside the text on a wide screen, a list above it on a phone. */
const nav = (h: H, current?: string): Html =>
    h.nav(
        [h.Class("docs-nav"), h.AriaLabel("Docs")],
        [
            h.ul(
                [],
                DOCS.map((d) =>
                    h.li(
                        [],
                        [
                            h.a(
                                [
                                    h.Href(`/docs/${d.slug}`),
                                    ...(d.slug === current ? [h.AriaCurrent("page")] : []),
                                ],
                                [d.title],
                            ),
                        ],
                    ),
                ),
            ),
        ],
    );

const frame = (h: H, model: Model, current: string | undefined, main: readonly Html[]): Html =>
    page(h, model, [
        h.section(
            [h.Class("guide-band")],
            [
                h.div(
                    [h.Class("docs-inner")],
                    [nav(h, current), h.div([h.Class("docs-main")], main)],
                ),
            ],
        ),
    ]);

export const docsIndex = (h: H, model: Model): Html =>
    frame(h, model, undefined, [
        h.header(
            [],
            [
                h.h1([], ["Docs"]),
                h.p(
                    [h.Class("lede")],
                    [
                        "How to monitor sites, APIs and servers, get alerted, publish a status page and run Uptime Kit yourself.",
                    ],
                ),
            ],
        ),
        h.ul(
            [h.Class("guide-index")],
            DOCS.map((d) =>
                h.li(
                    [],
                    [
                        link(
                            h,
                            `/docs/${d.slug}`,
                            h.span(
                                [],
                                [h.strong([], [d.title]), h.span([h.Class("muted")], [d.summary])],
                            ),
                        ),
                    ],
                ),
            ),
        ),
    ]);

export const doc = (h: H, model: Model, slug: string): Html => {
    const d = docBySlug(slug);
    if (!d) return notFound(h, `/docs/${slug}`);
    return frame(h, model, d.slug, [
        h.header(
            [],
            [
                h.p([h.Class("lp-label mono")], [link(h, "/docs", "Docs")]),
                h.h1([], [d.title]),
                h.p([h.Class("lede")], [d.summary]),
            ],
        ),
        h.article([h.Class("prose guide-prose"), h.InnerHTML(renderMarkdown(d.md))], []),
    ]);
};
