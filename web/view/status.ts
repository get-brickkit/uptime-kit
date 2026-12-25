import type { Html } from "foldkit/html";
import { OVERALL, SEVERITY_LABEL, ago, certNote, dateTime, formatPct } from "../domain";
import { Message, type Model } from "../model";
import type { PublicPage } from "../schemas";
import { LEGEND_DAYS, legend } from "./dither";
import { dayBars, dot, problem, saved, submitButton, textField, isBusy, type H } from "./ui";

const STATE_LABEL: Record<string, [string, string]> = {
    up: ["up", "Operational"],
    down: ["down", "Outage"],
    pending: ["idle", "Waiting"],
    unchecked: ["warn", "Not checked"],
    paused: ["idle", "Paused"],
    maintenance: ["maintenance", "Maintenance"],
};

const monitorRow = (h: H, m: PublicPage["groups"][number]["monitors"][number]): Html => {
    const [tone, label] = STATE_LABEL[m.state] ?? ["idle", m.state];
    return h.li(
        [h.Class("pub-monitor")],
        [
            h.div(
                [h.Class("pub-monitor-head")],
                [
                    h.strong([], [m.name]),
                    h.span(
                        [h.Class(`badge pub-state tone-${tone}`)],
                        [dot(h, tone as never), h.span([], [label])],
                    ),
                ],
            ),
            dayBars(h, m.days),
            m.certDaysLeft === null
                ? h.empty
                : h.span([h.Class("muted small")], [certNote(m.certDaysLeft) ?? ""]),
            h.div(
                [h.Class("pub-monitor-foot muted small")],
                [
                    h.span([], ["90 days ago"]),
                    h.strong([h.Class("mono")], [`${formatPct(m.uptime90d)} uptime`]),
                    h.span([], ["Today"]),
                ],
            ),
        ],
    );
};

const root = (h: H, page: PublicPage, children: Html[]): Html =>
    h.div(
        [h.Class("pub"), h.DataAttribute("theme", page.theme)],
        [page.customCss === "" ? h.empty : h.style([], [page.customCss]), ...children],
    );

const heading = (h: H, page: PublicPage): Html =>
    h.header(
        [h.Class("pub-head")],
        [
            page.logoUrl
                ? h.img([
                      h.Src(page.logoUrl),
                      h.Alt(""),
                      h.Class("pub-logo"),
                      h.Attribute("referrerpolicy", "no-referrer"),
                  ])
                : h.empty,
            h.h1([], [page.title]),
            page.description ? h.p([h.Class("muted")], [page.description]) : h.empty,
        ],
    );

const lockScreen = (h: H, model: Model, slug: string, page: PublicPage): Html =>
    root(h, page, [
        heading(h, page),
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

const subscribeSection = (h: H, model: Model, slug: string): Html =>
    h.section(
        [h.Class("pub-section")],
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

const ready = (h: H, model: Model, slug: string, page: PublicPage, demo = false): Html => {
    const overall = OVERALL[page.overall] ?? OVERALL.unknown!;
    return root(h, page, [
        h.div([h.Class(`pub-band tone-${overall.tone}`), h.AriaHidden(true)], []),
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
        heading(h, page),
        h.main(
            [h.Id("main")],
            [
                h.section(
                    [h.Class(`pub-banner tone-${overall.tone}`), h.AriaLive("polite")],
                    [dot(h, overall.tone), h.strong([], [overall.text])],
                ),
                page.incidents.length > 0
                    ? h.section(
                          [h.Class("pub-section")],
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
                          [h.Class("pub-section")],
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
                          [h.Class("pub-section")],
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
                                              h.time(
                                                  [h.Class("muted small")],
                                                  [dateTime(p.createdAt)],
                                              ),
                                          ],
                                      ),
                                  ),
                              ),
                          ],
                      )
                    : h.empty,
                ...page.groups.map((g) =>
                    h.section(
                        [h.Class("pub-section")],
                        [
                            h.h2([], [g.name]),
                            h.ul(
                                [h.Class("pub-list")],
                                g.monitors.map((m) => monitorRow(h, m)),
                            ),
                        ],
                    ),
                ),
                page.subscribe ? subscribeSection(h, model, slug) : h.empty,
            ],
        ),
        h.footer(
            [h.Class("pub-foot muted small")],
            [
                page.groups.length > 0 ? legend(h, LEGEND_DAYS) : h.empty,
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
                        certDaysLeft: null,
                        days: sampleDays(now, { 23: 99.1 }),
                    },
                    {
                        name: "Docs",
                        state: "up",
                        uptime90d: 100,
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
                        certDaysLeft: null,
                        days: sampleDays(now, { 0: 96.2, 41: 98.5, 42: 93 }),
                    },
                    {
                        name: "Webhooks",
                        state: "up",
                        uptime90d: 99.93,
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

export const statusDemo = (h: H, model: Model): Html =>
    ready(h, model, "demo", demoPage(model.now), true);
