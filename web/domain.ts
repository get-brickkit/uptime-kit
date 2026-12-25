import { MONITOR_KINDS, type MonitorType } from "./shared/monitor-types";
import type { MonitorView } from "./schemas";
import { isUnreadable } from "./shared/status-page";
import type { Timing } from "./shared/timing";

export type Tone = "up" | "down" | "warn" | "maintenance" | "idle";

/** An address that only the machine itself can reach, so no other one can call it. */
export const isLocalUrl = (url: string): boolean =>
    URL.canParse(url) &&
    /^(localhost|.+\.localhost|127\..+|0\.0\.0\.0|\[::1?\])$/.test(new URL(url).hostname);

export interface Status {
    tone: Tone;
    label: string;
}

export function statusOf(m: MonitorView, checking = false): Status {
    if (checking) return { tone: "idle", label: "Checking" };
    if (m.maintenance) return { tone: "maintenance", label: "Maintenance" };
    if (m.paused) return { tone: "idle", label: "Paused" };
    if (m.state === "down")
        return isUnreadable(m.last?.error)
            ? { tone: "warn", label: "No answer" }
            : { tone: "down", label: "Down" };
    // Nothing checks it: whatever it last was, it is not known to be up.
    if (m.unchecked) return { tone: "warn", label: "Not checked" };
    if (m.undecided) return { tone: "warn", label: "Too few answers" };
    if (m.state === "pending" && m.last === null) return { tone: "idle", label: "Waiting" };
    if (m.failures > 0) return { tone: "warn", label: `Retrying ${m.failures}/${m.retries}` };
    if (m.state === "pending") return { tone: "warn", label: "Retrying" };
    return { tone: "up", label: "Up" };
}

export function summarize(monitors: readonly MonitorView[]): { tone: Tone; text: string } {
    if (monitors.length === 0) return { tone: "idle", text: "Nothing to watch yet" };
    const live = monitors.filter((m) => !m.paused);
    const down = live.filter((m) => !m.maintenance && m.state === "down").length;
    if (down > 0)
        return {
            tone: "down",
            text: down === 1 ? "1 monitor is down" : `${down} monitors are down`,
        };
    if (live.length === 0) return { tone: "idle", text: "Every monitor is paused" };
    if (live.some((m) => m.maintenance))
        return { tone: "maintenance", text: "Maintenance in progress" };
    const lost = live.filter((m) => m.unchecked).length;
    if (lost > 0)
        return {
            tone: "warn",
            text: lost === 1 ? "1 monitor is not checked" : `${lost} monitors are not checked`,
        };
    const open = live.filter((m) => m.undecided).length;
    if (open > 0)
        return {
            tone: "warn",
            text: `Too few locations answered for ${open === 1 ? "1 monitor" : `${open} monitors`}`,
        };
    if (live.every((m) => m.last === null))
        return { tone: "idle", text: "Waiting for the first checks" };
    if (live.some((m) => m.failures > 0))
        return { tone: "warn", text: "Something is failing, retrying" };
    return { tone: "up", text: "All systems operational" };
}

export type Bucket = "up" | "down" | "unchecked" | "waiting" | "maintenance" | "paused";

/** Where a monitor is counted: the cards and the list filter both go by this. In the order of `statusOf`. */
export const bucketOf = (m: MonitorView): Bucket => {
    if (m.maintenance) return "maintenance";
    if (m.paused) return "paused";
    if (m.state === "down") return "down";
    if (m.unchecked) return "unchecked";
    return m.state === "pending" ? "waiting" : "up";
};

export function stats(monitors: readonly MonitorView[]) {
    const live = monitors.filter((m) => !m.paused && !m.maintenance);
    const lat = live.flatMap((m) => (m.avgLatencyMs === null ? [] : [m.avgLatencyMs]));
    const up = live.flatMap((m) => (m.uptime24h === null ? [] : [m.uptime24h]));
    const count = (bucket: Bucket) => monitors.filter((m) => bucketOf(m) === bucket).length;
    return {
        total: monitors.length,
        up: count("up"),
        down: count("down"),
        waiting: count("waiting"),
        avgLatencyMs: lat.length ? Math.round(lat.reduce((a, b) => a + b, 0) / lat.length) : null,
        uptime24h: up.length
            ? Math.round((up.reduce((a, b) => a + b, 0) / up.length) * 100) / 100
            : null,
    };
}

export const formatMs = (ms: number | null): string => (ms === null ? "n/a" : `${ms} ms`);
export const formatPct = (pct: number | null): string =>
    pct === null ? "n/a" : `${pct % 1 === 0 ? pct.toFixed(0) : pct.toFixed(2)}%`;

export function formatDuration(ms: number): string {
    const s = Math.round(ms / 1000);
    if (s < 60) return `${s}s`;
    const m = Math.round(s / 60);
    if (m < 90) return `${m} min`;
    const h = Math.round(m / 60);
    if (h < 48) return `${h} h`;
    return `${Math.round(h / 24)} d`;
}

export function ago(now: number, then: number | null): string {
    if (then === null) return "never";
    const s = Math.max(0, Math.round((now - then) / 1000));
    if (s < 5) return "just now";
    return `${formatDuration(s * 1000)} ago`;
}

export const dateTime = (ms: number): string =>
    new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export const clockTime = (ms: number): string =>
    new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

export const toLocalInput = (ms: number): string => {
    const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000);
    return d.toISOString().slice(0, 16);
};
export const fromLocalInput = (value: string): number => new Date(value).getTime();

export interface ChartPoint {
    t: number;
    latencyMs: number | null;
    down: boolean;
    timing?: Timing | null;
}

/** Every position is a percentage of the plot, from its left and top edges, so one drawing fits any width. */
export interface ChartGeometry {
    /** An SVG path in a 100 x 100 box. */
    line: string;
    /** The area under the line, as the points of a CSS `polygon()`. */
    area: string;
    /** One column per sample, wide enough to touch its neighbours. */
    columns: { x: number; y: number | null; left: number; width: number; point: ChartPoint }[];
    /** Time with failed checks. Samples in a row are one span. */
    downs: { left: number; width: number }[];
    yTicks: { y: number; label: string }[];
    xTicks: { x: number; label: string }[];
}

const DAY = 24 * 3_600_000;
/** What one sample covers. It is `BUCKET` in src/queries.ts. */
const SAMPLE = 10 * 60_000;

/** The smallest of 1, 2, 5 or 10 times a power of ten that puts `top` within four steps. */
const niceStep = (top: number): number => {
    const power = 10 ** Math.floor(Math.log10(top / 4));
    return power * ([1, 2, 5].find((m) => m * power * 4 >= top) ?? 10);
};

export function chartGeometry(series: readonly ChartPoint[], now: number): ChartGeometry {
    const from = now - DAY;
    const top = Math.max(4, ...series.map((p) => p.latencyMs ?? 0));
    const step = niceStep(top);
    const max = Math.ceil(top / step) * step;
    const round = (n: number) => Math.round(n * 100) / 100;
    const x = (t: number) => round(Math.min(100, Math.max(0, ((t - from) / DAY) * 100)));
    const y = (v: number) => round(100 - (v / max) * 100);

    const columns = series.map((point, i) => {
        const at = x(point.t);
        const before = series[i - 1];
        const after = series[i + 1];
        const left = before ? (x(before.t) + at) / 2 : at;
        const right = after ? (x(after.t) + at) / 2 : 100;
        return {
            x: at,
            y: point.latencyMs === null ? null : y(point.latencyMs),
            left: round(left),
            width: round(right - left),
            point,
        };
    });

    const runs: { x: number; y: number }[][] = [[]];
    for (const c of columns) {
        if (c.y === null) runs.push([]);
        else runs[runs.length - 1]!.push({ x: c.x, y: c.y });
    }
    const drawn = runs.filter((run) => run.length > 0);

    const downs: { from: number; to: number }[] = [];
    for (const [i, p] of series.entries()) {
        if (!p.down) continue;
        // The sample before decides, not the time between them: an hourly monitor has an hour between samples.
        if (series[i - 1]?.down) downs[downs.length - 1]!.to = p.t + SAMPLE;
        else downs.push({ from: p.t, to: p.t + SAMPLE });
    }

    const xTicks: { x: number; label: string }[] = [];
    const hour = new Date(from);
    hour.setMinutes(0, 0, 0);
    for (; hour.getTime() < now; hour.setHours(hour.getHours() + 1)) {
        const at = ((hour.getTime() - from) / DAY) * 100;
        // Clear of the left edge, and of "now" on the right.
        if (hour.getHours() % 6 === 0 && at > 5 && at < 88)
            xTicks.push({ x: round(at), label: clockTime(hour.getTime()) });
    }
    xTicks.push({ x: 100, label: "now" });

    return {
        line: drawn
            .map(
                (run) =>
                    run.map((p, i) => `${i === 0 ? "M" : "L"}${p.x} ${p.y}`).join(" ") +
                    // A path of one point draws nothing without a segment, and the first check is one point.
                    (run.length === 1 ? " h0" : ""),
            )
            .join(" "),
        area: drawn
            .flatMap((run) => [
                `${run[0]!.x}% 100%`,
                ...run.map((p) => `${p.x}% ${p.y}%`),
                `${run[run.length - 1]!.x}% 100%`,
            ])
            .join(", "),
        columns,
        downs: downs.map((d) => ({ left: x(d.from), width: round(x(d.to) - x(d.from)) })),
        yTicks: Array.from({ length: Math.round(max / step) + 1 }, (_, i) => ({
            y: y(i * step),
            label: formatMs(i * step),
        })),
        xTicks,
    };
}

export const SEVERITY_LABEL: Record<string, string> = {
    info: "Notice",
    minor: "Minor issue",
    major: "Major issue",
    critical: "Critical",
};

export const OVERALL: Record<string, { tone: Tone; text: string }> = {
    operational: { tone: "up", text: "All systems operational" },
    degraded: { tone: "warn", text: "Some systems are having problems" },
    outage: { tone: "down", text: "Major outage" },
    maintenance: { tone: "maintenance", text: "Scheduled maintenance" },
    unknown: { tone: "idle", text: "Status is not available yet" },
    unchecked: { tone: "warn", text: "Some systems are not being checked" },
    nodata: { tone: "warn", text: "There is no data for some systems" },
};

export function dayTone(uptime: number | null): Tone | "none" {
    if (uptime === null) return "none";
    if (uptime >= 99.9) return "up";
    if (uptime >= 95) return "warn";
    return "down";
}

export const browserZone = (): string => {
    try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    } catch {
        return "UTC";
    }
};

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const WEEKDAY_CHOICES = WEEKDAYS.map((label, i) => ({ value: String(i), label }));

export const describeWindow = (w: {
    kind: string;
    startsAt: number;
    endsAt: number;
    startTime: string;
    durationMin: number;
    timezone: string;
    weekdays: readonly number[];
    monthDays: readonly number[];
    activeFrom: string | null;
    activeUntil: string | null;
}): string => {
    if (w.kind === "once") return `${dateTime(w.startsAt)} to ${dateTime(w.endsAt)}`;
    if (w.kind === "manual") return "Switched on and off by hand";
    const when =
        w.kind === "daily"
            ? "Every day"
            : w.kind === "weekly"
              ? `Every ${[...w.weekdays]
                    .sort()
                    .map((d) => WEEKDAYS[d])
                    .join(", ")}`
              : `Day ${[...w.monthDays].sort((a, b) => a - b).join(", ")} of every month`;
    const range =
        w.activeFrom || w.activeUntil ? `, ${w.activeFrom ?? "…"} to ${w.activeUntil ?? "…"}` : "";
    return `${when} at ${w.startTime} for ${w.durationMin} min (${w.timezone})${range}`;
};

export const BADGES = [
    ["Status", "status"],
    ["Uptime, 24 hours", "uptime/24h"],
    ["Uptime, 7 days", "uptime/7d"],
    ["Uptime, 30 days", "uptime/30d"],
    ["Response time", "response-time"],
] as const;

/** What an owner is told before turning badges on: which figures then become public. */
export const badgeInvitation = (type: MonitorType): string =>
    `Show this monitor's ${MONITOR_KINDS[type].source === "alerts" ? "status and uptime" : "status, uptime and response time"} as images on a README or a site. Anyone with the address can see them, so they are off until you turn them on.`;

export function badgeSnippets(origin: string, token: string, name: string, type: MonitorType) {
    const timed = MONITOR_KINDS[type].source !== "alerts";
    return BADGES.filter(([, path]) => timed || path !== "response-time").map(([title, path]) => {
        const url = `${origin}/badge/${token}/${path}.svg`;
        return {
            title,
            url,
            markdown: `![${name} ${title.toLowerCase()}](${url})`,
            html: `<img src="${url}" alt="${name.replace(/[<>&"]/g, "")} ${title.toLowerCase()}">`,
        };
    });
}

export const certNote = (days: number | null): string | null =>
    days === null
        ? null
        : days < 0
          ? "Certificate expired"
          : `Certificate expires in ${days} ${days === 1 ? "day" : "days"}`;
