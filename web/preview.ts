/** What the status page editor's preview shows: the saved page, the unsaved settings, and a good or a bad day. */
import type { PublicPage, StatusPage } from "./schemas";
import { safeCss } from "./shared/css";
import { lookSettings } from "./shared/designs";

export type Scenario = "fine" | "down";

type Monitor = PublicPage["groups"][number]["monitors"][number];

const https = (url: string) => (/^https:\/\/\S+$/.test(url) ? url : "");

const today = (m: Monitor, uptime: number): Monitor => ({
    ...m,
    days: m.days.map((d, i) => (i === m.days.length - 1 ? { ...d, uptime } : d)),
});

/** Every service up, and nothing going on. */
const fine = (page: PublicPage): PublicPage => ({
    ...page,
    overall: page.groups.some((g) => g.monitors.length) ? "operational" : "unknown",
    groups: page.groups.map((g) => ({
        ...g,
        monitors: g.monitors.map((m) => ({ ...today(m, 100), state: "up" })),
    })),
    incidents: [],
    maintenance: [],
    posts: page.posts.filter((p) => p.resolved),
});

/** The first service is down, with an update about it and planned work, so every part shows. */
const down = (page: PublicPage, now: number): PublicPage => {
    const calm = fine(page);
    const first = calm.groups.flatMap((g) => g.monitors)[0];
    if (!first) return calm;
    const open = page.posts.filter((p) => !p.resolved);
    return {
        ...calm,
        overall: calm.groups.flatMap((g) => g.monitors).length === 1 ? "outage" : "degraded",
        groups: calm.groups.map((g) => ({
            ...g,
            monitors: g.monitors.map((m) => (m === first ? { ...today(m, 91), state: "down" } : m)),
        })),
        incidents: [{ monitor: first.name, since: now - 18 * 60_000 }],
        maintenance: page.maintenance.length
            ? page.maintenance
            : [
                  {
                      title: "Example maintenance",
                      startsAt: now + 7_200_000,
                      endsAt: now + 10_800_000,
                  },
              ],
        posts: [
            ...(open.length
                ? open
                : [
                      {
                          title: "Example update",
                          body: "This is how an update you post about an incident looks.",
                          severity: "major",
                          resolved: false,
                          createdAt: now - 12 * 60_000,
                      },
                  ]),
            ...calm.posts,
        ],
    };
};

export const previewPage = (
    saved: PublicPage,
    draft: StatusPage,
    show: { state: Scenario; mode: "light" | "dark"; now: number; mail: boolean },
): PublicPage => {
    const page = show.state === "down" ? down(saved, show.now) : fine(saved);
    return {
        ...page,
        title: draft.title,
        description: draft.description,
        logoUrl: https(draft.logoUrl),
        footer: draft.footer,
        customCss: safeCss(draft.customCss),
        theme: show.mode,
        look: lookSettings(draft),
        // Visitors see the form only where the server can send mail.
        subscribe: show.mail && draft.emailUpdates !== "off",
        groups: draft.showCertExpiry
            ? page.groups
            : page.groups.map((g) => ({
                  ...g,
                  monitors: g.monitors.map((m) => ({ ...m, certDaysLeft: null })),
              })),
    };
};
