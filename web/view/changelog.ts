import type { Html } from "foldkit/html";
import { RELEASES, type Release } from "../changelog";
import { REPO_URL } from "../deploy";
import { renderMarkdown } from "../markdown";
import type { Model } from "../model";
import { band, page } from "./guides";
import { link, pill, type H } from "./ui";

const longDate = (date: string) =>
    new Date(date).toLocaleDateString("en-US", { dateStyle: "long", timeZone: "UTC" });

const release = (h: H, r: Release, latest: boolean): Html =>
    h.section(
        [h.Class("guide-band release"), h.Id(r.version)],
        [
            h.div(
                [h.Class("guide-inner")],
                [
                    h.header(
                        [h.Class("release-head")],
                        [
                            h.h2([], [r.version]),
                            h.a(
                                [
                                    h.Class("release-anchor mono"),
                                    h.Href(`#${r.version}`),
                                    h.AriaLabel(`Link to ${r.version}`),
                                ],
                                ["#"],
                            ),
                            latest ? pill(h, "up", "Latest") : h.empty,
                            r.date
                                ? h.time(
                                      [h.Class("muted small"), h.Datetime(r.date)],
                                      [longDate(r.date)],
                                  )
                                : h.empty,
                            h.a(
                                [
                                    h.Class("release-source small"),
                                    h.Href(`${REPO_URL}/releases/tag/v${r.version}`),
                                    h.AriaLabel(`GitHub release ${r.version}`),
                                ],
                                ["GitHub release"],
                            ),
                        ],
                    ),
                    h.div([h.Class("prose guide-prose"), h.InnerHTML(renderMarkdown(r.notes))], []),
                ],
            ),
        ],
    );

export const changelog = (h: H, model: Model): Html => {
    // An install carries the list it was built with, so its first entry may not be the latest release.
    const installed = model.instance?.edition === "self-hosted";
    return page(h, model, [
        band(h, [
            h.header(
                [],
                [
                    h.h1([], ["Changelog"]),
                    h.p([h.Class("lede")], ["What is new in each release of Wakebird."]),
                    h.p(
                        [h.Class("release-follow small")],
                        [
                            link(h, "https://wakebird.dev/changelog.xml", "RSS feed"),
                            installed
                                ? h.span(
                                      [h.Class("muted")],
                                      [
                                          "This list came with your install. ",
                                          link(
                                              h,
                                              "https://wakebird.dev/changelog",
                                              "See newer releases",
                                          ),
                                      ],
                                  )
                                : h.empty,
                        ],
                    ),
                ],
            ),
        ]),
        ...RELEASES.map((r, i) => release(h, r, i === 0 && !installed)),
    ]);
};
