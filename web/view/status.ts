import type { Html } from "foldkit/html";
import { DESIGNS, DESIGN_IDS, DEFAULT_LOOK, lookOf, type Look } from "../shared/designs";
import { OVERALL, SEVERITY_LABEL, ago, dateTime } from "../domain";
import { Message, type Model } from "../model";
import type { PublicPage } from "../schemas";
import { LEGEND_DAYS, legend } from "./dither";
import { mark, monitorsOf, services, summary } from "./status-blocks";
import { problem, saved, submitButton, textField, isBusy, type H } from "./ui";

const root = (h: H, page: PublicPage, look: Look, children: Html[]): Html =>
    h.div(
        [
            h.Class("pub skin"),
            h.DataAttribute("theme", page.theme),
            ...Object.entries(look.attributes).map(([name, value]) => h.DataAttribute(name, value)),
            h.Style(look.colors),
        ],
        [page.customCss === "" ? h.empty : h.style([], [page.customCss]), ...children],
    );

const image = (h: H, src: string, className: string): Html =>
    h.img([
        h.Src(src),
        h.Alt(""),
        h.Class(className),
        h.Attribute("referrerpolicy", "no-referrer"),
    ]);

const heading = (h: H, page: PublicPage, look: Look): Html => {
    const logo = page.logoUrl ? image(h, page.logoUrl, "pub-logo") : h.empty;
    const title = h.h1([], [page.title]);
    const about = page.description ? h.p([h.Class("muted")], [page.description]) : h.empty;
    const cover = look.headerUrl ? image(h, look.headerUrl, "pub-cover") : h.empty;
    switch (look.design.head) {
        case "plain":
            return h.header([h.Class("pub-head")], [logo, title, about]);
        case "band":
            return h.header(
                [h.Class("pub-head")],
                [cover, h.div([h.Class("pub-head-in")], [logo, title, about])],
            );
        default:
            return h.header(
                [h.Class("pub-head")],
                [h.div([h.Class("pub-brand")], [logo, title]), about, cover],
            );
    }
};

const lockScreen = (h: H, model: Model, slug: string, page: PublicPage): Html => {
    const look = lookOf(page.look);
    return root(h, page, look, [
        heading(h, page, look),
        h.main(
            [h.Id("main"), h.Class("pub-lock")],
            [
                h.form(
                    [h.Class("form"), h.OnSubmit(Message.SubmittedUnlock({ slug }))],
                    [
                        h.p([h.Class("muted")], ["This status page is protected."]),
                        textField(h, model, {
                            key: "unlock.password",
                            label: "Password",
                            type: "password",
                            autocomplete: "current-password",
                            required: true,
                        }),
                        problem(h, model, "unlock"),
                        submitButton(h, "Open the page", isBusy(model, "unlock")),
                    ],
                ),
            ],
        ),
    ]);
};

const subscribeSection = (h: H, model: Model, slug: string, preview: boolean): Html =>
    h.section(
        [h.Class("pub-section pub-updates"), ...(preview ? [h.Attribute("inert", "")] : [])],
        [
            h.h2([], ["Get updates"]),
            h.form(
                [h.Class("pub-subscribe"), h.OnSubmit(Message.SubmittedSubscribe({ slug }))],
                [
                    textField(h, model, {
                        key: "subscribe.email",
                        label: "Email",
                        type: "email",
                        autocomplete: "email",
                        required: true,
                    }),
                    submitButton(h, "Subscribe", isBusy(model, "subscribe")),
                ],
            ),
            saved(h, model, "subscribe"),
            problem(h, model, "subscribe"),
        ],
    );

const events = (h: H, model: Model, page: PublicPage, look: Look): Html[] => {
    const aside = look.design.events === "aside" && monitorsOf(page).length > 0;
    return [
        page.incidents.length === 0 && aside
            ? h.section(
                  [h.Class("pub-section pub-events")],
                  [
                      h.h2([], ["Active incidents"]),
                      h.p([h.Class("pub-none muted")], ["No open incidents."]),
                  ],
              )
            : h.empty,
        page.incidents.length > 0
            ? h.section(
                  [h.Class("pub-section pub-events")],
                  [
                      h.h2([], ["Current incidents"]),
                      h.ul(
                          [h.Class("pub-list")],
                          page.incidents.map((i) =>
                              h.li(
                                  [h.Class("pub-incident")],
                                  [
                                      h.strong([], [`${i.monitor} is not responding`]),
                                      h.span(
                                          [h.Class("muted small")],
                                          [
                                              `Since ${dateTime(i.since)} (${ago(model.now, i.since)})`,
                                          ],
                                      ),
                                  ],
                              ),
                          ),
                      ),
                  ],
              )
            : h.empty,
        page.maintenance.length > 0
            ? h.section(
                  [h.Class("pub-section pub-events")],
                  [
                      h.h2([], ["Scheduled maintenance"]),
                      h.ul(
                          [h.Class("pub-list")],
                          page.maintenance.map((w) =>
                              h.li(
                                  [h.Class("pub-incident maintenance")],
                                  [
                                      h.strong([], [w.title]),
                                      h.span(
                                          [h.Class("muted small")],
                                          [
                                              w.endsAt === null
                                                  ? `Since ${dateTime(w.startsAt)}`
                                                  : `${dateTime(w.startsAt)} to ${dateTime(w.endsAt)}`,
                                          ],
                                      ),
                                  ],
                              ),
                          ),
                      ),
                  ],
              )
            : h.empty,
        page.posts.length > 0
            ? h.section(
                  [h.Class("pub-section pub-events")],
                  [
                      h.h2([], ["Updates"]),
                      h.ul(
                          [h.Class("pub-list")],
                          page.posts.map((p) =>
                              h.li(
                                  [h.Class(`pub-post sev-${p.severity}`)],
                                  [
                                      h.div(
                                          [h.Class("pub-post-head")],
                                          [
                                              h.strong([], [p.title]),
                                              h.span(
                                                  [
                                                      h.Class(
                                                          `badge pub-tag tone-${p.resolved ? "up" : p.severity === "info" ? "idle" : p.severity === "minor" ? "warn" : "down"}`,
                                                      ),
                                                  ],
                                                  [
                                                      p.resolved
                                                          ? "Resolved"
                                                          : (SEVERITY_LABEL[p.severity] ??
                                                            p.severity),
                                                  ],
                                              ),
                                          ],
                                      ),
                                      p.body ? h.p([], [p.body]) : h.empty,
                                      h.time([h.Class("muted small")], [dateTime(p.createdAt)]),
                                  ],
                              ),
                          ),
                      ),
                  ],
              )
            : h.empty,
    ];
};

export const ready = (
    h: H,
    model: Model,
    slug: string,
    page: PublicPage,
    options: { demo?: boolean; preview?: boolean; above?: Html } = {},
): Html => {
    const look = lookOf(page.look);
    const { demo = false, preview = false } = options;
    const beside = look.design.events === "aside" && monitorsOf(page).length > 0;
    const rest = beside
        ? [
              h.div(
                  [h.Class("pub-columns")],
                  [
                      h.div([h.Class("pub-services")], services(h, page, look)),
                      h.div([h.Class("pub-aside")], events(h, model, page, look)),
                  ],
              ),
          ]
        : [...events(h, model, page, look), ...services(h, page, look)];
    return root(h, page, look, [
        look.design.head === "plain"
            ? h.div(
                  [
                      h.Class(`pub-band tone-${(OVERALL[page.overall] ?? OVERALL.unknown!).tone}`),
                      h.AriaHidden(true),
                  ],
                  [],
              )
            : h.empty,
        demo
            ? h.p(
                  [h.Class("pub-demo small")],
                  [
                      "A sample page with made-up data. ",
                      h.a([h.Href("/guides/self-hosting")], ["Self-host Wakebird"]),
                      " to make your own.",
                  ],
              )
            : h.empty,
        options.above ?? h.empty,
        heading(h, page, look),
        h.main(
            [h.Id("main")],
            [
                summary(h, page, look),
                ...rest,
                page.subscribe ? subscribeSection(h, model, slug, preview) : h.empty,
            ],
        ),
        h.footer(
            [h.Class("pub-foot muted small")],
            [
                page.groups.length === 0
                    ? h.empty
                    : look.history !== "none"
                      ? legend(h, LEGEND_DAYS, look.design.list !== "cards")
                      : look.design.list === "dense"
                        ? marks(h)
                        : h.empty,
                page.footer ? h.p([h.Class("pub-footer")], [page.footer]) : h.empty,
                demo
                    ? h.empty
                    : h.p([], [h.a([h.Href(`/status/${slug}/rss`)], ["Subscribe with RSS"])]),
                h.p(
                    [],
                    [
                        "Updated automatically. Powered by ",
                        h.a([h.Href(model.instance?.appUrl ?? "/")], ["Wakebird"]),
                        ", built on ",
                        h.a(
                            [
                                h.Href("https://brickkit.dev"),
                                h.Target("_blank"),
                                h.Rel("noopener noreferrer"),
                            ],
                            ["Brick"],
                        ),
                        ".",
                    ],
                ),
            ],
        ),
    ]);
};

const marks = (h: H): Html =>
    h.ul(
        [h.Class("legend muted small"), h.AriaLabel("What the shapes mean")],
        (
            [
                ["up", "Operational"],
                ["down", "Outage"],
                ["maintenance", "Maintenance"],
                ["idle", "Waiting or paused"],
            ] as const
        ).map(([tone, label]) => h.li([], [mark(h, tone), h.span([], [label])])),
    );

export const statusPage = (h: H, model: Model): Html => {
    if (model.publicState === "ready" && model.publicPage && model.route._tag === "Status")
        return model.publicPage.locked
            ? lockScreen(h, model, model.route.slug, model.publicPage)
            : ready(h, model, model.route.slug, model.publicPage);
    const message =
        model.publicState === "notFound"
            ? [
                  "This status page does not exist.",
                  "Check the address, or ask whoever sent you the link.",
              ]
            : model.publicState === "failed"
              ? ["The status page could not be loaded.", "Try again in a moment."]
              : ["Loading status…", ""];
    return h.div(
        [h.Class("pub")],
        [
            h.main(
                [h.Id("main"), h.Class("pub-empty")],
                [h.h1([], [message[0]!]), h.p([h.Class("muted")], [message[1]!])],
            ),
        ],
    );
};

const DAY_MS = 86_400_000;

const sampleDays = (now: number, dips: Readonly<Record<number, number>>) =>
    Array.from({ length: 90 }, (_, i) => {
        const back = 89 - i;
        return {
            day: new Date(now - back * DAY_MS).toISOString().slice(0, 10),
            uptime: dips[back] ?? 100,
        };
    });

export const demoPage = (now: number): PublicPage => {
    const tonight = new Date(now);
    tonight.setHours(23, 0, 0, 0);
    return {
        title: "Acme Cloud status",
        description: "Live status of the Acme Cloud website, API and dashboard.",
        logoUrl: "",
        footer: "Questions? Write to support@acme.example.",
        customCss: "",
        theme: "auto",
        look: DEFAULT_LOOK,
        locked: false,
        subscribe: false,
        overall: "degraded",
        groups: [
            {
                name: "Website",
                monitors: [
                    {
                        name: "acme.example",
                        state: "up",
                        uptime90d: 99.98,
                        uptime30d: 99.98,
                        certDaysLeft: null,
                        days: sampleDays(now, { 23: 99.1 }),
                    },
                    {
                        name: "Docs",
                        state: "up",
                        uptime90d: 100,
                        uptime30d: 100,
                        certDaysLeft: null,
                        days: sampleDays(now, {}),
                    },
                ],
            },
            {
                name: "API",
                monitors: [
                    {
                        name: "Public API",
                        state: "down",
                        uptime90d: 99.71,
                        uptime30d: 99.71,
                        certDaysLeft: null,
                        days: sampleDays(now, { 0: 96.2, 41: 98.5, 42: 93 }),
                    },
                    {
                        name: "Webhooks",
                        state: "up",
                        uptime90d: 99.93,
                        uptime30d: 99.93,
                        certDaysLeft: null,
                        days: sampleDays(now, { 0: 99, 58: 97 }),
                    },
                ],
            },
            {
                name: "Dashboard",
                monitors: [
                    {
                        name: "app.acme.example",
                        state: "up",
                        uptime90d: 99.99,
                        uptime30d: 99.99,
                        certDaysLeft: 12,
                        days: sampleDays(now, { 67: 99.5 }),
                    },
                ],
            },
        ],
        incidents: [{ monitor: "Public API", since: now - 18 * 60_000 }],
        maintenance: [
            {
                title: "Database upgrade",
                startsAt: tonight.getTime(),
                endsAt: tonight.getTime() + 2 * 3_600_000,
            },
        ],
        posts: [
            {
                title: "Slow responses from the API",
                body: "Some API requests time out. We found the cause and are rolling out a fix.",
                severity: "major",
                resolved: false,
                createdAt: now - 12 * 60_000,
            },
            {
                title: "Website briefly unavailable",
                body: "The website was down for 13 minutes during a deploy. It is back to normal.",
                severity: "minor",
                resolved: true,
                createdAt: now - 23 * DAY_MS,
            },
        ],
    };
};

/** The frame in the page editor: the page as sent, and nothing until it is. */
export const statusPreview = (h: H, model: Model): Html =>
    model.framed === null
        ? h.div([h.Class("pub")], [])
        : ready(h, model, "preview", model.framed, { preview: true });

/** The sample page can try on every theme. */
const themeSwitcher = (h: H, chosen: string): Html =>
    h.div(
        [h.Class("pub-try"), h.Role("group"), h.AriaLabel("Try a theme")],
        DESIGN_IDS.map((id) =>
            h.button(
                [
                    h.Type("button"),
                    h.AriaPressed(id === chosen ? "true" : "false"),
                    h.OnClick(Message.UpdatedField({ key: "demo.design", value: id })),
                ],
                [DESIGNS[id].name],
            ),
        ),
    );

export const statusDemo = (h: H, model: Model): Html => {
    const design = model.fields["demo.design"] || "signal";
    return ready(
        h,
        model,
        "demo",
        { ...demoPage(model.now), look: { ...DEFAULT_LOOK, design } },
        { demo: true, above: themeSwitcher(h, design) },
    );
};
