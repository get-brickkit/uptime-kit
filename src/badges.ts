import { xml } from "./pages";

export const BADGE_COLORS = {
    up: "#2e9e63",
    down: "#d1453b",
    maintenance: "#3b6fd1",
    idle: "#8a8f99",
    warn: "#c98a14",
} as const;

/** A shields-style badge, as SVG text. Widths are estimated from the text, as the font is the viewer's. */
export const badgeSvg = (label: string, value: string, color: string) => {
    const w = (s: string) => Math.ceil(s.length * 6.4) + 12;
    const [lw, vw] = [w(label), w(value)];
    const text = `${xml(label)}: ${xml(value)}`;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${lw + vw}" height="20" role="img" aria-label="${text}"><title>${text}</title><linearGradient id="s" x2="0" y2="100%"><stop offset="0" stop-color="#bbb" stop-opacity=".1"/><stop offset="1" stop-opacity=".1"/></linearGradient><clipPath id="r"><rect width="${lw + vw}" height="20" rx="3" fill="#fff"/></clipPath><g clip-path="url(#r)"><rect width="${lw}" height="20" fill="#555"/><rect x="${lw}" width="${vw}" height="20" fill="${xml(color)}"/><rect width="${lw + vw}" height="20" fill="url(#s)"/></g><g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11"><text x="${lw / 2}" y="14">${xml(label)}</text><text x="${lw + vw / 2}" y="14">${xml(value)}</text></g></svg>`;
};

/** The addresses of a monitor's badges. */
export const badgeUrls = (baseURL: string, token: string) => ({
    status: `${baseURL}/badge/${token}/status.svg`,
    uptime24h: `${baseURL}/badge/${token}/uptime/24h.svg`,
    uptime7d: `${baseURL}/badge/${token}/uptime/7d.svg`,
    uptime30d: `${baseURL}/badge/${token}/uptime/30d.svg`,
    responseTime: `${baseURL}/badge/${token}/response-time.svg`,
});

export const KINDS = ["status", "uptime/24h", "uptime/7d", "uptime/30d", "response-time"] as const;
export type BadgeKind = (typeof KINDS)[number];

export interface BadgeFigures {
    name: string;
    state: string;
    uptime24h: number | null;
    uptime7d: number | null;
    uptime30d: number | null;
    avgLatencyMs: number | null;
}

/** The label and value a badge of this kind shows for a monitor's figures. */
export const badgeContent = (kind: BadgeKind, f: BadgeFigures, label?: string) => {
    const pct = (n: number | null) => (n === null ? "n/a" : `${Math.round(n * 100) / 100}%`);
    const percent = (n: number | null) => ({
        value: pct(n),
        color:
            n === null
                ? BADGE_COLORS.idle
                : n >= 99
                  ? BADGE_COLORS.up
                  : n >= 95
                    ? BADGE_COLORS.warn
                    : BADGE_COLORS.down,
    });
    switch (kind) {
        case "status":
            return {
                label: label ?? f.name,
                value: f.state,
                color:
                    f.state === "up"
                        ? BADGE_COLORS.up
                        : f.state === "down"
                          ? BADGE_COLORS.down
                          : f.state === "maintenance"
                            ? BADGE_COLORS.maintenance
                            : BADGE_COLORS.idle,
            };
        case "uptime/24h":
            return { label: label ?? "uptime 24h", ...percent(f.uptime24h) };
        case "uptime/7d":
            return { label: label ?? "uptime 7d", ...percent(f.uptime7d) };
        case "uptime/30d":
            return { label: label ?? "uptime 30d", ...percent(f.uptime30d) };
        case "response-time":
            return {
                label: label ?? "response time",
                value: f.avgLatencyMs === null ? "n/a" : `${f.avgLatencyMs} ms`,
                color: f.avgLatencyMs === null ? BADGE_COLORS.idle : BADGE_COLORS.up,
            };
    }
};
