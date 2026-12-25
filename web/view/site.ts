import type { Html } from "foldkit/html";
import { Message, SESSION, type Model } from "../model";
import {
    LEGEND_CHECKS,
    backdrop,
    dayCell,
    legend,
    loader,
    sparkline,
    tick,
    type Kind,
} from "./dither";
import { badge, dot, problem, isBusy, submitButton, textField, link, type H } from "./ui";
import { icon, type IconName } from "./icons";
import { KINDS_BY_USE, KIND_NAME, brandIcon } from "./brand-icons";
import { PLATFORM_NAME, platformIcon, type Platform } from "./platform-icons";
import { or, passwordsOn, providerButtons, providersOf, ssoProblem } from "./sso";

export const logo = (h: H): Html =>
    h.svg(
        [h.ViewBox("0 0 24 24"), h.Class("logo"), h.AriaHidden(true)],
        [
            h.rect(
                [
                    h.X("3"),
                    h.Y("12"),
                    h.Width("4.5"),
                    h.Height("9"),
                    h.Class("logo-bar"),
                    h.Rx("1.5"),
                ],
                [],
            ),
            h.rect(
                [
                    h.X("9.75"),
                    h.Y("6"),
                    h.Width("4.5"),
                    h.Height("15"),
                    h.Class("logo-bar"),
                    h.Rx("1.5"),
                ],
                [],
            ),
            h.rect(
                [
                    h.X("16.5"),
                    h.Y("9"),
                    h.Width("4.5"),
                    h.Height("12"),
                    h.Class("logo-bar"),
                    h.Rx("1.5"),
                ],
                [],
            ),
            h.circle([h.Cx("12"), h.Cy("3"), h.R("2"), h.Class("logo-dot")], []),
        ],
    );

export const brand = (h: H, href = "/"): Html =>
    link(
        h,
        href,
        h.span([h.Class("brand-inner")], [logo(h), h.span([h.Class("brand-name")], ["Wakebird"])]),
        "brand",
    );

export const marketingBar = (h: H, model: Model): Html =>
    h.header(
        [h.Class("site-bar")],
        [
            brand(
                h,
                model.session === SESSION.SignedIn && model.instance?.edition !== "self-hosted"
                    ? "/home"
                    : "/",
            ),
            h.nav(
                [h.Class("site-nav"), h.AriaLabel("Account")],
                [
                    link(h, "/docs", "Docs", "nav-link wide-only"),
                    link(h, "/guides", "Guides", "nav-link wide-only"),
                    link(h, "/changelog", "Changelog", "nav-link wide-only"),
                    ...(model.session === SESSION.SignedIn
                        ? [link(h, "/", "Open dashboard", "btn primary")]
                        : model.instance?.edition === "self-hosted"
                          ? [link(h, "/signin", "Sign in", "btn primary")]
                          : // shortcut: the hosted service is not open yet, so the public site points to self-hosting; restore sign-in and sign-up links at launch.
                            [link(h, "/guides/self-hosting", "Self-host it", "btn primary")]),
                ],
            ),
        ],
    );

const COVERS = [
    "HTTP",
    "HTTPS",
    "Keyword",
    "TCP",
    "TLS expiry",
    "Slack",
    "Discord",
    "Email",
    "Webhooks",
] as const;

const STEPS: readonly (readonly [string, string, string])[] = [
    [
        "Add",
        "https://api.example.com/health",
        "Paste a URL or a host and port. Checks start within seconds.",
    ],
    [
        "Alert",
        "#ops on Slack · test sent",
        "Attach a Slack, Discord, email or webhook channel, and send a test.",
    ],
    [
        "Share",
        "status.example.com",
        "Group your monitors, pick an address, and link it from your site.",
    ],
];

const SAMPLE_BEATS = (downs: readonly number[], maint: readonly number[]): Kind[] =>
    Array.from({ length: 44 }, (_, i) =>
        downs.includes(i) ? "down" : maint.includes(i) ? "maint" : "up",
    );
const SAMPLE_RESPONSE = [
    182, 176, 190, 171, 168, 184, 201, 188, 175, 169, 172, 180, 214, 236, 198, 183, 177, 170, 166,
    174, 181, 179, 173, 182,
];

const sampleBeats = (h: H, kinds: readonly Kind[]): Html =>
    h.div(
        [h.Class("beats")],
        kinds.map((kind) => tick(h, kind)),
    );

const TIP: Record<Kind, (i: number) => string> = {
    up: (i) => `Up · ${SAMPLE_RESPONSE[i % SAMPLE_RESPONSE.length]} ms`,
    warn: () => "Slow",
    down: () => "Down · 503",
    maint: () => "Maintenance",
    none: () => "No data",
};

const liveBeats = (h: H, kinds: readonly Kind[]): Html =>
    h.div(
        [h.Class("beats")],
        kinds.map((kind, i) => {
            const ago = kinds.length - 1 - i;
            return h.span(
                [
                    h.Class("tip"),
                    h.DataAttribute(
                        "tip",
                        `${ago === 0 ? "Now" : `${ago} min ago`} · ${TIP[kind](i)}`,
                    ),
                ],
                [tick(h, kind)],
            );
        }),
    );

const DEMO_DOWN = [40, 41, 42, 43];
const DEMO_RECOVERED = [37, 38, 39, 40];

const demoAlert = (h: H, demo: Model["demo"]): Html =>
    demo === "idle"
        ? h.empty
        : h.div(
              [h.Class(`lp-alert tone-${demo === "down" ? "down" : "up"}`), h.Role("status")],
              [
                  h.span(
                      [h.Class("lp-msg-from mono")],
                      ["Sent to #ops on Slack", h.span([], ["now"])],
                  ),
                  h.strong(
                      [],
                      [
                          dot(h, demo === "down" ? "down" : "up"),
                          demo === "down"
                              ? "api.example.com is down"
                              : "api.example.com is back up",
                      ],
                  ),
                  h.span(
                      [h.Class("muted small")],
                      [
                          demo === "down"
                              ? "503 Service Unavailable, after 2 retries. Incident opened."
                              : "Down for 4 min. Incident closed.",
                      ],
                  ),
              ],
          );

const sample = (h: H, demo: Model["demo"]): Html => {
    const down = demo === "down";
    return h.figure(
        [
            h.Class("sample"),
            h.AriaLabel(
                down
                    ? "Example dashboard: api.example.com is down, www.example.com is up, db.example.com is in maintenance."
                    : "Example dashboard: api.example.com is up, www.example.com is up, db.example.com is in maintenance.",
            ),
        ],
        [
            h.div(
                [h.Class("sample-row")],
                [
                    h.div(
                        [h.Class("sample-head")],
                        [
                            badge(
                                h,
                                down
                                    ? { tone: "down", label: "Down" }
                                    : { tone: "up", label: "Up" },
                            ),
                            h.strong([], ["api.example.com"]),
                            h.span(
                                [h.Class("muted mono")],
                                [demo === "idle" ? "99.96%" : "99.87%"],
                            ),
                        ],
                    ),
                    liveBeats(
                        h,
                        SAMPLE_BEATS(
                            [
                                17,
                                18,
                                ...(down ? DEMO_DOWN : demo === "recovered" ? DEMO_RECOVERED : []),
                            ],
                            [],
                        ),
                    ),
                    h.div(
                        [h.Class("sample-foot muted small")],
                        [
                            h.span([], [down ? "No response" : "Response 182 ms"]),
                            sparkline(h, "spark-hero", SAMPLE_RESPONSE, "Example response time"),
                        ],
                    ),
                ],
            ),
            h.div(
                [h.Class("sample-row")],
                [
                    h.div(
                        [h.Class("sample-head")],
                        [
                            badge(h, { tone: "up", label: "Up" }),
                            h.strong([], ["www.example.com"]),
                            h.span([h.Class("muted mono")], ["100%"]),
                        ],
                    ),
                    liveBeats(h, SAMPLE_BEATS([], [])),
                ],
            ),
            h.div(
                [h.Class("sample-row")],
                [
                    h.div(
                        [h.Class("sample-head")],
                        [
                            badge(h, { tone: "maintenance", label: "Maintenance" }),
                            h.strong([], ["db.example.com:5432"]),
                            h.span([h.Class("muted mono")], ["99.98%"]),
                        ],
                    ),
                    liveBeats(h, SAMPLE_BEATS([], [36, 37, 38, 39, 40, 41, 42, 43])),
                ],
            ),
            demoAlert(h, demo),
            legend(h, LEGEND_CHECKS),
        ],
    );
};

const checkLog = (h: H): Html =>
    h.ul(
        [h.Class("lp-log mono"), h.AriaHidden(true)],
        (
            [
                ["GET", "api.example.com/health", "200 · 182 ms", "up"],
                ["GET", "www.example.com", "found “Sign in”", "up"],
                ["TCP", "db.example.com:5432", "open · 4 ms", "up"],
                ["TLS", "example.com", "expires in 12 days", "warn"],
            ] as const
        ).map(([verb, target, result, tone]) =>
            h.li(
                [],
                [
                    h.span([h.Class("lp-verb")], [verb]),
                    h.span([h.Class("lp-target")], [target]),
                    h.span([h.Class(`lp-result tone-${tone}`)], [dot(h, tone), result]),
                ],
            ),
        ),
    );

const alertFeed = (h: H): Html =>
    h.div(
        [h.Class("lp-feed"), h.AriaHidden(true)],
        (
            [
                [
                    "down",
                    "api.example.com is down",
                    "503 Service Unavailable, after 2 retries",
                    "14:02",
                ],
                ["up", "api.example.com is back up", "Down for 4 min 12 s", "14:06"],
            ] as const
        ).map(([tone, title, body, time]) =>
            h.div(
                [h.Class("lp-msg")],
                [
                    h.span([h.Class("lp-msg-from mono")], ["#ops", h.span([], [time])]),
                    h.strong([], [dot(h, tone), title]),
                    h.span([h.Class("muted")], [body]),
                ],
            ),
        ),
    );

const DAYS = (bad: Partial<Record<number, Kind>>): Kind[] =>
    Array.from({ length: 30 }, (_, i) => bad[i] ?? "up");

const statusMini = (h: H): Html =>
    h.div(
        [h.Class("lp-status"), h.AriaHidden(true)],
        [
            h.div([h.Class("lp-status-banner tone-up")], [dot(h, "up"), "All systems operational"]),
            ...(
                [
                    ["API", "99.95%", DAYS({ 9: "warn", 21: "down" })],
                    ["Website", "100%", DAYS({})],
                ] as const
            ).map(([name, pct, days]) =>
                h.div(
                    [h.Class("lp-status-row")],
                    [
                        h.div(
                            [h.Class("lp-status-head")],
                            [h.span([], [name]), h.span([h.Class("muted mono")], [pct])],
                        ),
                        h.div(
                            [h.Class("days")],
                            days.map((kind) => dayCell(h, kind, "")),
                        ),
                    ],
                ),
            ),
        ],
    );

const retryTrail = (h: H): Html =>
    h.ol(
        [h.Class("lp-trail mono"), h.AriaHidden(true)],
        (
            [
                ["down", "14:01:40", "Check failed"],
                ["down", "14:02:00", "Retry failed"],
                ["down", "14:02:20", "Retry failed: incident opened"],
                ["maintenance", "02:00", "Maintenance window: not counted"],
            ] as const
        ).map(([tone, time, what]) =>
            h.li([h.Class(`tone-${tone}`)], [dot(h, tone), h.span([], [time]), h.span([], [what])]),
        ),
    );

const BENTO: readonly (readonly [string, string, string, (h: H) => Html, string?])[] = [
    [
        "Checks",
        "Check what matters",
        "HTTP and HTTPS with status ranges and keyword checks, plain TCP ports, and certificate expiry with a warning window you choose.",
        checkLog,
    ],
    [
        "Alerts",
        "Hear about it first",
        "Slack, Discord, email or any webhook. Once per outage, and again when the service is back.",
        alertFeed,
    ],
    [
        "Status pages",
        "Tell your customers",
        "A public page with 90 days of uptime, your own incident updates and scheduled maintenance.",
        statusMini,
        "/demo",
    ],
    [
        "No false alarms",
        "Down means down",
        "Retries before a monitor counts as down, and maintenance windows that keep planned work out of your incidents and your numbers.",
        retryTrail,
    ],
];

const FEATURES: readonly (readonly [IconName, string, string])[] = [
    [
        "monitors",
        "Nine kinds of monitor",
        "HTTP(S) with keyword and JSON checks, TCP, ping, DNS, WebSocket, push heartbeats, certificate expiry, Prometheus Alertmanager and the status pages of your providers.",
    ],
    [
        "check",
        "Tuned per monitor",
        "Interval, timeout and retries. Reminders while it stays down, tags, groups, and upside-down checks for things that should fail.",
    ],
    [
        "notifications",
        "Incidents",
        "An incident opens when a monitor is down after its retries and closes, with its duration, when it recovers.",
    ],
    [
        "maintenance",
        "Maintenance windows",
        "One-off, daily, weekly, monthly or a manual switch, in your time zone. Planned work stays out of incidents and uptime.",
    ],
    [
        "pages",
        "Status pages",
        "Your own domain, a password if you want one, an RSS feed, and SVG badges for your README.",
    ],
    [
        "team",
        "Teams",
        "Invite people by email. Owners, admins and members share one set of monitors, channels and pages.",
    ],
    [
        "import",
        "Import",
        "Bring monitors, channels and status pages from Uptime Kuma, Gatus or Checkmate, with a preview first.",
    ],
    [
        "key",
        "API keys",
        "Read your monitors, incidents and status pages from scripts with a key that is read-only or read and write.",
    ],
];

const MCP_READ: readonly (readonly [string, IconName])[] = [
    ["list_monitors", "monitors"],
    ["get_monitor", "monitors"],
    ["list_incidents", "notifications"],
    ["get_status_page", "pages"],
    ["recent_changes", "search"],
];
const MCP_WRITE: readonly (readonly [string, IconName])[] = [
    ["create_monitors", "monitors"],
    ["update_monitor", "settings"],
    ["pause_monitor", "monitors"],
    ["check_monitor_now", "check"],
    ["create_channel", "notifications"],
    ["create_status_page", "pages"],
    ["post_status_update", "pages"],
];

const PLATFORMS: readonly Platform[] = [
    "coolify",
    "dokploy",
    "openship",
    "railway",
    "render",
    "docker",
];

const ctaRow = (h: H, model: Model): Html =>
    h.div(
        [h.Class("cta-row")],
        model.session === SESSION.SignedIn
            ? [link(h, "/", "Open dashboard", "btn primary lg")]
            : [
                  link(h, "/guides/self-hosting", "Self-host it", "btn primary lg"),
                  link(h, "/docs", "Read the docs", "btn secondary lg"),
              ],
    );

export const siteFooter = (h: H): Html =>
    h.footer(
        [h.Class("lp-foot")],
        [
            h.div(
                [h.Class("lp-foot-row muted small")],
                [
                    brand(h),
                    h.nav(
                        [h.Class("lp-foot-links"), h.AriaLabel("Site")],
                        [
                            link(h, "/docs", "Docs"),
                            link(h, "/guides/uptime-kuma", "From Uptime Kuma"),
                            link(h, "/guides/gatus", "From Gatus"),
                            link(h, "/guides/checkmate", "From Checkmate"),
                            link(h, "/guides/self-hosting", "Self-hosting"),
                            link(h, "/changelog", "Changelog"),
                        ],
                    ),
                ],
            ),
            h.div(
                [h.Class("lp-foot-row lp-foot-meta muted small")],
                [
                    h.span(
                        [],
                        [
                            "Checks run from one location. Private and internal addresses cannot be monitored.",
                        ],
                    ),
                    h.span(
                        [h.Class("lp-credit")],
                        [
                            "Built with ",
                            h.a([h.Href("https://brickkit.dev")], ["Brickkit"]),
                            " by ",
                            h.a([h.Href("https://elregaldo.com")], ["Chandraprakash"]),
                        ],
                    ),
                ],
            ),
            h.p([h.Class("lp-wordmark"), h.AriaHidden(true)], ["Wakebird"]),
        ],
    );

export const landing = (h: H, model: Model): Html =>
    h.div(
        [h.Class("site dark lp-page")],
        [
            marketingBar(h, model),
            h.main(
                [h.Id("main"), h.Class("lp")],
                [
                    h.section(
                        [h.Class("lp-hero")],
                        [
                            backdrop(h, "hero"),
                            h.div(
                                [h.Class("lp-hero-copy")],
                                [
                                    h.h1([], ["Know it is down before your users do."]),
                                    h.p(
                                        [h.Class("lede")],
                                        [
                                            "Wakebird watches your websites, APIs and servers around the clock, alerts you the moment something breaks, and keeps your customers informed with a status page.",
                                        ],
                                    ),
                                    ctaRow(h, model),
                                    h.p(
                                        [h.Class("muted small")],
                                        [
                                            "Free to run on your own server. A hosted version is coming later. ",
                                            link(h, "/demo", "See a sample status page"),
                                        ],
                                    ),
                                ],
                            ),
                            h.div(
                                [h.Class("lp-window")],
                                [
                                    h.div(
                                        [h.Class("lp-window-bar mono")],
                                        [
                                            h.span([h.Class("lp-light")], []),
                                            h.span([h.Class("lp-light")], []),
                                            h.span([h.Class("lp-light")], []),
                                            h.span([h.Class("grow")], ["Monitors"]),
                                            h.button(
                                                [
                                                    h.Type("button"),
                                                    h.Class(
                                                        `lp-demo ${model.demo === "down" ? "tone-up" : "tone-down"}`,
                                                    ),
                                                    h.OnClick(Message.ClickedDemo()),
                                                ],
                                                [
                                                    model.demo === "down"
                                                        ? "Bring it back"
                                                        : "Simulate an outage",
                                                ],
                                            ),
                                        ],
                                    ),
                                    sample(h, model.demo),
                                ],
                            ),
                        ],
                    ),
                    h.ul(
                        [
                            h.Class("lp-covers mono"),
                            h.AriaLabel("What it checks and where it alerts"),
                        ],
                        COVERS.map((name) => h.li([], [name])),
                    ),
                    h.section(
                        [h.Class("lp-statement")],
                        [
                            h.p(
                                [],
                                [
                                    "Check every minute. ",
                                    h.span([h.Class("dim-1")], ["Alert once per outage. "]),
                                    h.span([h.Class("dim-2")], ["Tell your customers the rest."]),
                                ],
                            ),
                        ],
                    ),
                    h.section(
                        [h.Class("lp-bento"), h.AriaLabel("What it does")],
                        BENTO.map(([label, title, body, art, more]) =>
                            h.article(
                                [h.Class("lp-cell")],
                                [
                                    h.div(
                                        [h.Class("lp-cell-copy")],
                                        [
                                            h.p([h.Class("lp-label mono")], [label]),
                                            h.h2([], [title]),
                                            h.p([h.Class("muted")], [body]),
                                            more
                                                ? link(h, more, "See a sample page", "lp-more")
                                                : h.empty,
                                        ],
                                    ),
                                    h.div([h.Class("lp-art")], [art(h)]),
                                ],
                            ),
                        ),
                    ),
                    h.section(
                        [h.Class("lp-split lp-alerts"), h.AriaLabel("Alerts")],
                        [
                            h.div(
                                [h.Class("lp-split-copy")],
                                [
                                    h.h2(
                                        [h.Class("lp-h2")],
                                        ["Alerts where your team already is."],
                                    ),
                                    h.p(
                                        [h.Class("muted")],
                                        [
                                            "Send a message to Slack or Discord, or an email, when a monitor goes down. Add as many channels as you like and attach them per monitor.",
                                        ],
                                    ),
                                    h.ul(
                                        [h.Class("lp-points muted")],
                                        [
                                            h.li(
                                                [],
                                                ["One alert per outage, and one when it recovers."],
                                            ),
                                            h.li(
                                                [],
                                                [
                                                    "Optional reminders every few minutes while it stays down.",
                                                ],
                                            ),
                                            h.li([], ["A test button on every channel."]),
                                            h.li(
                                                [],
                                                [
                                                    "Run an Apprise API server? One channel reaches the services Apprise supports.",
                                                ],
                                            ),
                                        ],
                                    ),
                                ],
                            ),
                            h.ul(
                                [h.Class("lp-chips mono")],
                                KINDS_BY_USE.map((kind) =>
                                    h.li([], [brandIcon(h, kind), KIND_NAME[kind]]),
                                ),
                            ),
                        ],
                    ),
                    h.section(
                        [h.Class("lp-features"), h.AriaLabel("Features")],
                        FEATURES.map(([name, title, body]) =>
                            h.article(
                                [h.Class("lp-feature")],
                                [icon(h, name), h.h3([], [title]), h.p([h.Class("muted")], [body])],
                            ),
                        ),
                    ),
                    h.section(
                        [h.Class("lp-split lp-mcp"), h.AriaLabel("MCP server")],
                        [
                            h.div(
                                [h.Class("lp-split-copy")],
                                [
                                    h.h2(
                                        [h.Class("lp-h2")],
                                        ["Let your AI agent watch it for you."],
                                    ),
                                    h.p(
                                        [h.Class("muted")],
                                        [
                                            "Wakebird has an MCP server. Point an agent such as Claude Code or Cursor at /mcp and sign in with OAuth, or use an API key. The agent can read your monitors, incidents and status pages.",
                                        ],
                                    ),
                                    h.p(
                                        [h.Class("muted")],
                                        [
                                            "Give it write access and it can also create, edit, pause and check monitors, add channels and post status updates. You choose read-only or write when you approve it.",
                                        ],
                                    ),
                                ],
                            ),
                            h.div(
                                [h.Class("lp-art lp-tools")],
                                [
                                    h.code(
                                        [h.Class("lp-field mono")],
                                        [
                                            "claude mcp add --transport http wakebird https://uptime.example.com/mcp",
                                        ],
                                    ),
                                    h.p([h.Class("lp-label mono")], ["Read"]),
                                    h.ul(
                                        [h.Class("lp-chips mono")],
                                        MCP_READ.map(([n, i]) => h.li([], [icon(h, i), n])),
                                    ),
                                    h.p([h.Class("lp-label mono")], ["With write access"]),
                                    h.ul(
                                        [h.Class("lp-chips mono")],
                                        MCP_WRITE.map(([n, i]) => h.li([], [icon(h, i), n])),
                                    ),
                                ],
                            ),
                        ],
                    ),
                    h.section(
                        [h.Class("lp-split lp-selfhost"), h.AriaLabel("Self-hosting")],
                        [
                            h.div(
                                [h.Class("lp-split-copy")],
                                [
                                    h.h2(
                                        [h.Class("lp-h2")],
                                        ["Host it yourself, wherever you like."],
                                    ),
                                    h.p(
                                        [h.Class("muted")],
                                        [
                                            "Wakebird is one Docker image and a Postgres database. Your monitors, checks and status pages stay on your server.",
                                        ],
                                    ),
                                    h.ul(
                                        [h.Class("lp-points muted")],
                                        [
                                            h.li(
                                                [],
                                                [
                                                    "Run one command. It asks for your address and an optional mail server, starts everything and prints a link to create your account.",
                                                ],
                                            ),
                                            h.li(
                                                [],
                                                [
                                                    "Or deploy the image on the platform you already use.",
                                                ],
                                            ),
                                            h.li(
                                                [],
                                                [
                                                    "Optional backups every 6 hours to S3 or R2, encrypted when you set a key.",
                                                ],
                                            ),
                                        ],
                                    ),
                                    h.div(
                                        [h.Class("cta-row")],
                                        [
                                            link(
                                                h,
                                                "/guides/self-hosting",
                                                "Read the self-hosting guide",
                                                "btn secondary",
                                            ),
                                        ],
                                    ),
                                ],
                            ),
                            h.div(
                                [h.Class("lp-art lp-tools")],
                                [
                                    h.code(
                                        [h.Class("lp-field mono")],
                                        ["curl -fsSL https://wakebird.dev/install.sh | sh"],
                                    ),
                                    h.p([h.Class("lp-label mono")], ["Deploy on"]),
                                    h.ul(
                                        [h.Class("lp-chips mono")],
                                        PLATFORMS.map((p) =>
                                            h.li([], [platformIcon(h, p), PLATFORM_NAME[p]]),
                                        ),
                                    ),
                                ],
                            ),
                        ],
                    ),
                    h.section(
                        [h.Class("lp-steps-block")],
                        [
                            h.h2([h.Class("lp-h2")], ["Up and running in a few minutes."]),
                            h.ol(
                                [h.Class("lp-steps")],
                                STEPS.map(([label, sampleText, body]) =>
                                    h.li(
                                        [],
                                        [
                                            h.p([h.Class("lp-label mono")], [label]),
                                            h.code([h.Class("lp-field mono")], [sampleText]),
                                            h.p([h.Class("muted small")], [body]),
                                        ],
                                    ),
                                ),
                            ),
                        ],
                    ),
                    h.section(
                        [h.Class("lp-cta")],
                        [
                            h.div([h.Class("lp-dots"), h.AriaHidden(true)], []),
                            h.h2([h.Class("lp-h2")], ["Run it on your server in a few minutes."]),
                            ctaRow(h, model),
                        ],
                    ),
                ],
            ),
            siteFooter(h),
        ],
    );

const authPanel = (h: H): Html =>
    h.aside(
        [h.Class("auth-panel"), h.AriaHidden(true)],
        [
            backdrop(h, "panel"),
            h.div(
                [h.Class("auth-panel-inner")],
                [
                    h.p(
                        [h.Class("auth-quote")],
                        [
                            "Check every minute. ",
                            h.span([h.Class("dim-1")], ["Alert once per outage."]),
                        ],
                    ),
                    h.div(
                        [h.Class("auth-panel-card")],
                        [
                            h.div(
                                [h.Class("sample-head")],
                                [
                                    badge(h, { tone: "up", label: "Up" }),
                                    h.strong([], ["api.example.com"]),
                                    h.span([h.Class("muted mono")], ["99.96%"]),
                                ],
                            ),
                            sampleBeats(h, SAMPLE_BEATS([30, 31], [12, 13])),
                            alertFeed(h),
                        ],
                    ),
                ],
            ),
        ],
    );

const notice = (h: H, model: Model): Html =>
    model.notice === null
        ? h.empty
        : h.p([h.Class("auth-notice tone-up"), h.Role("status")], [dot(h, "up"), model.notice]);

const authShell = (
    h: H,
    model: Model,
    title: string,
    intro: string,
    form: Html,
    swap: Html,
): Html =>
    h.div(
        [h.Class("site dark")],
        [
            h.main(
                [h.Id("main"), h.Class("auth-split")],
                [
                    h.section(
                        [h.Class("auth-side")],
                        [
                            brand(h),
                            h.div(
                                [h.Class("auth-form")],
                                [
                                    h.h1([], [title]),
                                    h.p([h.Class("muted")], [intro]),
                                    notice(h, model),
                                    form,
                                    h.p([h.Class("muted small swap")], [swap]),
                                ],
                            ),
                        ],
                    ),
                    authPanel(h),
                ],
            ),
        ],
    );

export const signIn = (h: H, model: Model, note?: string): Html =>
    authShell(
        h,
        model,
        "Sign in",
        note ?? "Welcome back. Sign in to see your monitors.",
        h.div(
            [h.Class("auth-methods")],
            [
                providerButtons(h, model),
                ssoProblem(h, model),
                h.button(
                    [
                        h.Type("button"),
                        h.Class("btn secondary passkey-btn"),
                        h.OnClick(Message.ClickedPasskeySignIn()),
                        h.Disabled(isBusy(model, "form:signin")),
                    ],
                    [icon(h, "passkey"), "Sign in with a passkey"],
                ),
                ...(passwordsOn(model)
                    ? [or(h, "or with your password"), signInForm(h, model)]
                    : [problem(h, model, "form:signin")]),
            ],
        ),
        model.instance?.signUpOpen === false
            ? h.span(
                  [],
                  [
                      providersOf(model).length > 0
                          ? "New here? Continue with your provider, or ask an admin of this server to invite you."
                          : "New here? Ask an admin of this server to invite you.",
                  ],
              )
            : passwordsOn(model)
              ? h.span([], ["New here? ", link(h, "/signup", "Create an account")])
              : h.span([], ["New here? Continue with your provider to make an account."]),
    );

const signInForm = (h: H, model: Model): Html =>
    h.form(
        [h.Class("form"), h.OnSubmit(Message.SubmittedSignIn())],
        [
            textField(h, model, {
                key: "signin.email",
                label: "Email",
                type: "email",
                required: true,
                autocomplete: "email",
                wide: true,
            }),
            textField(h, model, {
                key: "signin.password",
                label: "Password",
                type: "password",
                required: true,
                autocomplete: "current-password",
                wide: true,
            }),
            link(h, "/forgot-password", "Forgot your password?", "forgot small"),
            problem(h, model, "form:signin"),
            submitButton(h, "Sign in", isBusy(model, "form:signin")),
        ],
    );

export const signUp = (h: H, model: Model): Html =>
    authShell(
        h,
        model,
        "Create your account",
        model.instance?.signUpOpen === false
            ? "This server takes new accounts by invitation. Use the address your invitation was sent to."
            : "Start monitoring in a few minutes.",
        h.div(
            [h.Class("auth-methods")],
            [
                providerButtons(h, model),
                ssoProblem(h, model),
                ...(!passwordsOn(model)
                    ? []
                    : [providersOf(model).length > 0 ? or(h) : h.empty, signUpForm(h, model)]),
            ],
        ),
        h.span([], ["Already have an account? ", link(h, "/signin", "Sign in")]),
    );

const signUpForm = (h: H, model: Model): Html =>
    h.form(
        [h.Class("form"), h.OnSubmit(Message.SubmittedSignUp())],
        [
            textField(h, model, {
                key: "signup.name",
                label: "Name",
                autocomplete: "name",
                wide: true,
                hint: "Optional",
            }),
            textField(h, model, {
                key: "signup.email",
                label: "Email",
                type: "email",
                required: true,
                autocomplete: "email",
                wide: true,
            }),
            textField(h, model, {
                key: "signup.password",
                label: "Password",
                type: "password",
                required: true,
                autocomplete: "new-password",
                wide: true,
                hint: "At least 8 characters",
            }),
            problem(h, model, "form:signup"),
            submitButton(h, "Create account", isBusy(model, "form:signup")),
        ],
    );

export const setup = (h: H, model: Model): Html => {
    const field = (
        key: string,
        label: string,
        more: { type?: string; autocomplete: string; hint?: string; required?: boolean },
    ) => textField(h, model, { key: `setup.${key}`, label, wide: true, ...more });
    if (model.setupLink !== "works") {
        const checking = model.setupLink === "checking";
        return authShell(
            h,
            model,
            "Set up Wakebird",
            model.errors["form:setup"] !== undefined
                ? "The setup link could not be checked. Reload the page to try again."
                : checking
                  ? "Checking your setup link…"
                  : "This server has no account yet. To create it, open the setup link from the server's log.",
            h.div(
                [h.Class("auth-methods")],
                checking
                    ? [problem(h, model, "form:setup")]
                    : [
                          ssoProblem(h, model),
                          h.p([], ["With Docker Compose, run this in the folder of compose.yml:"]),
                          h.div(
                              [h.Class("snippet")],
                              [
                                  h.pre(
                                      [h.Class("snippet-body")],
                                      [h.code([], ["docker compose logs app | grep /setup"])],
                                  ),
                              ],
                          ),
                          h.p([], ["Otherwise, look in your platform's logs."]),
                      ],
            ),
            h.span([], ["The newest link is the one that works. A restart prints a new one."]),
        );
    }
    const team = field("team", "Team name", {
        autocomplete: "organization",
        hint: "Optional. My team if left empty",
    });
    const providers =
        providersOf(model).length === 0 ? [] : [providerButtons(h, model), ssoProblem(h, model)];
    return authShell(
        h,
        model,
        "Create the first account",
        "It owns this server. Invite your team after you sign in.",
        passwordsOn(model)
            ? h.div(
                  [h.Class("auth-methods")],
                  [
                      h.form(
                          [h.Class("form"), h.OnSubmit(Message.SubmittedSetup())],
                          [
                              field("name", "Name", { autocomplete: "name", hint: "Optional" }),
                              field("email", "Email", {
                                  type: "email",
                                  autocomplete: "email",
                                  required: true,
                              }),
                              field("password", "Password", {
                                  type: "password",
                                  autocomplete: "new-password",
                                  required: true,
                                  hint: "At least 8 characters",
                              }),
                              team,
                              problem(h, model, "form:setup"),
                              submitButton(h, "Create account", isBusy(model, "form:setup")),
                          ],
                      ),
                      ...(providers.length === 0 ? [] : [or(h), ...providers]),
                  ],
              )
            : h.div([h.Class("auth-methods")], [h.div([h.Class("form")], [team]), ...providers]),
        h.span([], ["This link stops working once the account exists."]),
    );
};

export const forgotPassword = (h: H, model: Model): Html =>
    authShell(
        h,
        model,
        "Reset your password",
        "Enter the email of your account. We will send a link to choose a new password.",
        h.form(
            [h.Class("form"), h.OnSubmit(Message.SubmittedForgotPassword())],
            [
                textField(h, model, {
                    key: "forgot.email",
                    label: "Email",
                    type: "email",
                    required: true,
                    autocomplete: "email",
                    wide: true,
                }),
                problem(h, model, "form:forgot"),
                submitButton(h, "Send reset link", isBusy(model, "form:forgot")),
            ],
        ),
        h.span([], ["Remembered it? ", link(h, "/signin", "Sign in")]),
    );

export const resetPassword = (h: H, model: Model): Html =>
    authShell(
        h,
        model,
        "Choose a new password",
        "Your other sessions and connected agents are signed out once it is changed. If this is the first time you confirm this address, older passkeys are removed too.",
        h.form(
            [h.Class("form"), h.OnSubmit(Message.SubmittedResetPassword())],
            [
                textField(h, model, {
                    key: "reset.password",
                    label: "New password",
                    type: "password",
                    required: true,
                    autocomplete: "new-password",
                    wide: true,
                    hint: "At least 8 characters",
                }),
                problem(h, model, "form:reset"),
                submitButton(h, "Change password", isBusy(model, "form:reset")),
            ],
        ),
        h.span([], ["Link expired? ", link(h, "/forgot-password", "Ask for a new one")]),
    );

export const loading = (h: H): Html =>
    h.div([h.Class("site")], [h.main([h.Class("auth"), h.Id("main")], [loader(h, "Loading…")])]);

export const notFound = (h: H, path: string): Html =>
    h.div(
        [h.Class("site dark")],
        [
            h.header([h.Class("site-bar")], [brand(h)]),
            h.main(
                [h.Id("main"), h.Class("auth")],
                [
                    h.section(
                        [h.Class("card auth-card")],
                        [
                            h.h1([], ["Page not found"]),
                            h.p([h.Class("muted")], [`There is nothing at ${path}.`]),
                            link(h, "/", "Go home", "btn primary"),
                        ],
                    ),
                ],
            ),
        ],
    );
