import type { Html } from "foldkit/html";
import { Message, type Model } from "../model";
import { SETTINGS_TABS, settingsTab, type AppRoute, type SettingsTab } from "../route";
import { confirmDialog } from "./dialog";
import { icon, type IconName } from "./icons";
import { brand } from "./site";
import { link, type H } from "./ui";

type Link = { label: string; href: string; icon: IconName };

const tags =
    (...names: string[]) =>
    (r: AppRoute) =>
        names.includes(r._tag);

// Import has no row of its own: its button is in the Monitors header.
const MONITORING: readonly (Link & { on: (r: AppRoute) => boolean })[] = [
    { label: "Monitors", href: "/", icon: "monitors", on: tags("Home", "Monitor", "Import") },
    {
        label: "Status pages",
        href: "/status-pages",
        icon: "pages",
        on: tags("StatusPages", "StatusPage"),
    },
    { label: "Maintenance", href: "/maintenance", icon: "maintenance", on: tags("Maintenance") },
    {
        label: "Notifications",
        href: "/notifications",
        icon: "notifications",
        on: tags("Notifications"),
    },
];

const TABS: Record<SettingsTab, readonly [string, IconName]> = {
    profile: ["Profile", "user"],
    team: ["Team", "team"],
    security: ["Security", "shield"],
    "api-keys": ["API keys", "key"],
    mail: ["Mail", "mail"],
};

export const isAdmin = (model: Model) =>
    model.workspace?.role === "owner" || model.workspace?.role === "admin";

/** The Mail tab is for the owners and admins of a self-hosted server; the hosted service sends mail itself. */
export const settingsTabsFor = (model: Model): readonly SettingsTab[] =>
    SETTINGS_TABS.filter(
        (t) => t !== "mail" || (model.instance?.edition === "self-hosted" && isAdmin(model)),
    );

export const tabLabel = (tab: SettingsTab) => TABS[tab][0];

const navRow = (h: H, item: Link, current: boolean, badge: Html = h.empty): Html =>
    h.li(
        [],
        [
            h.a(
                [
                    h.Href(item.href),
                    h.Class("side-item"),
                    h.Title(item.label),
                    ...(current ? [h.AriaCurrent("page")] : []),
                ],
                [icon(h, item.icon), h.span([h.Class("side-text")], [item.label]), badge],
            ),
        ],
    );

const group = (h: H, label: string, rows: readonly Html[]): Html =>
    h.div(
        [h.Class("side-group")],
        [h.p([h.Class("side-label")], [label]), h.ul([h.Class("side-list")], [...rows])],
    );

/** The frame around every signed-in screen: a sidebar, a slim top bar and the page inset as a panel. */
export const shell = (
    h: H,
    model: Model,
    content: readonly Html[],
    crumbs: readonly { label: string; href?: string }[] = [],
    pageClass = "",
): Html => {
    const down = model.monitors.filter(
        (m) => m.state === "down" && !m.paused && !m.maintenance,
    ).length;
    const tab = settingsTab(model.route);
    return h.div(
        [
            h.Class("app"),
            h.DataAttribute("collapsed", String(model.collapsed)),
            h.DataAttribute("nav-open", String(model.navOpen)),
        ],
        [
            h.aside(
                [
                    h.Id("sidebar"),
                    h.Class("sidebar"),
                    // Escape closes the drawer; the handler is only there while it is open.
                    ...(model.navOpen
                        ? [h.OnKeyDown((key) => Message.SetNav({ open: key !== "Escape" }))]
                        : []),
                ],
                [
                    h.div(
                        [h.Class("side-head")],
                        [
                            brand(h),
                            h.button(
                                [
                                    h.Type("button"),
                                    h.Class("icon-btn only-narrow"),
                                    h.AriaLabel("Close menu"),
                                    h.OnClick(Message.SetNav({ open: false })),
                                ],
                                [icon(h, "close")],
                            ),
                        ],
                    ),
                    h.nav(
                        [h.Class("side-nav"), h.AriaLabel("Sections")],
                        [
                            group(
                                h,
                                "Monitoring",
                                MONITORING.map((item) =>
                                    navRow(
                                        h,
                                        item,
                                        item.on(model.route),
                                        item.label === "Monitors" && down > 0
                                            ? h.span(
                                                  [h.Class("count")],
                                                  [
                                                      String(down),
                                                      h.span([h.Class("vh")], [" down"]),
                                                  ],
                                              )
                                            : h.empty,
                                    ),
                                ),
                            ),
                            group(h, "Settings", [
                                ...settingsTabsFor(model).map((t) =>
                                    navRow(
                                        h,
                                        {
                                            label: tabLabel(t),
                                            href: `/settings/${t}`,
                                            icon: TABS[t][1],
                                        },
                                        model.route._tag === "Settings" && tab === t,
                                    ),
                                ),
                                h.li(
                                    [],
                                    [
                                        h.button(
                                            [
                                                h.Type("button"),
                                                h.Class("side-item"),
                                                h.OnClick(
                                                    Message.ClickedAskDelete({
                                                        kind: "signout",
                                                        id: "",
                                                        name: "",
                                                    }),
                                                ),
                                            ],
                                            [
                                                icon(h, "signOut"),
                                                h.span([h.Class("side-text")], ["Sign out"]),
                                            ],
                                        ),
                                    ],
                                ),
                            ]),
                        ],
                    ),
                ],
            ),
            h.div([h.Class("scrim"), h.OnClick(Message.SetNav({ open: false }))], []),
            h.div(
                [h.Class("app-body")],
                [
                    h.header(
                        [h.Class("app-top")],
                        [
                            h.button(
                                [
                                    h.Type("button"),
                                    h.Class("icon-btn only-narrow"),
                                    h.AriaLabel("Open menu"),
                                    h.AriaControls("sidebar"),
                                    h.AriaExpanded(model.navOpen),
                                    h.OnClick(Message.SetNav({ open: true })),
                                ],
                                [icon(h, "menu")],
                            ),
                            h.button(
                                [
                                    h.Type("button"),
                                    h.Class("icon-btn only-wide"),
                                    h.AriaLabel(
                                        model.collapsed ? "Expand sidebar" : "Collapse sidebar",
                                    ),
                                    h.AriaControls("sidebar"),
                                    h.AriaExpanded(!model.collapsed),
                                    h.OnClick(Message.ToggledSidebar()),
                                ],
                                [icon(h, "sidebar")],
                            ),
                            crumbs.length === 0
                                ? h.empty
                                : h.nav(
                                      [h.Class("crumbs"), h.AriaLabel("Breadcrumb")],
                                      crumbs.flatMap((c, i) => [
                                          i > 0 ? h.span([h.AriaHidden(true)], ["/"]) : h.empty,
                                          c.href
                                              ? link(h, c.href, c.label)
                                              : h.span([h.AriaCurrent("page")], [c.label]),
                                      ]),
                                  ),
                        ],
                    ),
                    h.main([h.Id("main"), h.Class(`page ${pageClass}`.trim())], content),
                ],
            ),
            confirmDialog(h, model),
        ],
    );
};
