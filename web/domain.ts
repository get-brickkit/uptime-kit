import type { MonitorView } from "./schemas";

/** The rules of the screens, as pure functions: what to call a monitor's state, how to word numbers, where a chart's points go. */

export type Tone = "up" | "down" | "warn" | "maintenance" | "idle";

export interface Status {
    tone: Tone;
    label: string;
}

/**
 * What a monitor is, in a word a person reads: maintenance and pause win over
 * what the last check said, and a monitor that failed but is within its retries
 * is "Retrying", not up and not down.
 */
export function statusOf(m: MonitorView, checking = false): Status {
    if (checking) return { tone: "idle", label: "Checking" };
    if (m.maintenance) return { tone: "maintenance", label: "Maintenance" };
    if (m.paused) return { tone: "idle", label: "Paused" };
    if (m.state === "down") return { tone: "down", label: "Down" };
    if (m.state === "pending" && m.last === null) return { tone: "idle", label: "Waiting" };
    if (m.failures > 0) return { tone: "warn", label: `Retrying ${m.failures}/${m.retries}` };
    if (m.state === "pending") return { tone: "warn", label: "Retrying" };
    return { tone: "up", label: "Up" };
}

/** The headline over the board. */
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
    if (live.every((m) => m.last === null))
        return { tone: "idle", text: "Waiting for the first checks" };
    if (live.some((m) => m.failures > 0))
        return { tone: "warn", text: "Something is failing, retrying" };
    return { tone: "up", text: "All systems operational" };
}

export function stats(monitors: readonly MonitorView[]) {
    const live = monitors.filter((m) => !m.paused && !m.maintenance);
    const lat = live.flatMap((m) => (m.avgLatencyMs === null ? [] : [m.avgLatencyMs]));
    const up = live.flatMap((m) => (m.uptime24h === null ? [] : [m.uptime24h]));
    return {
        total: monitors.length,
        up: live.filter((m) => m.state === "up").length,
        down: live.filter((m) => m.state === "down").length,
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

/** "5 min ago", from two times in milliseconds. */
export function ago(now: number, then: number | null): string {
    if (then === null) return "never";
    const s = Math.max(0, Math.round((now - then) / 1000));
    if (s < 5) return "just now";
    return `${formatDuration(s * 1000)} ago`;
}

export const dateTime = (ms: number): string =>
    new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/** The value of an `<input type="datetime-local">` for a time, in local time. */
export const toLocalInput = (ms: number): string => {
    const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000);
    return d.toISOString().slice(0, 16);
};
export const fromLocalInput = (value: string): number => new Date(value).getTime();

export interface ChartGeometry {
    width: number;
    height: number;
    line: string;
    area: string;
    /** Down buckets, as x positions. */
    downs: number[];
    yTicks: { y: number; label: string }[];
    xTicks: { x: number; label: string }[];
    max: number;
}

const PAD = { left: 46, right: 10, top: 10, bottom: 22 };

/** The response-time chart of a 24 hour series: a line and the area under it, gaps where a bucket had no answer. */
export function chartGeometry(
    series: readonly { t: number; latencyMs: number | null; down: boolean }[],
    now: number,
    width = 640,
    height = 200,
): ChartGeometry {
    const from = now - 24 * 3_600_000;
    const values = series.flatMap((p) => (p.latencyMs === null ? [] : [p.latencyMs]));
    const top = Math.max(50, ...values);
    const max = Math.ceil(top / 50) * 50;
    const w = width - PAD.left - PAD.right;
    const h = height - PAD.top - PAD.bottom;
    const x = (t: number) => PAD.left + ((t - from) / (now - from)) * w;
    const y = (v: number) => PAD.top + h - (v / max) * h;
    const round = (n: number) => Math.round(n * 10) / 10;

    let line = "";
    let area = "";
    let run: { x: number; y: number }[] = [];
    const flush = () => {
        if (run.length > 0) {
            line +=
                run.map((p, i) => `${i === 0 ? "M" : "L"}${round(p.x)} ${round(p.y)}`).join(" ") +
                " ";
            const base = PAD.top + h;
            area +=
                `M${round(run[0]!.x)} ${base} ` +
                run.map((p) => `L${round(p.x)} ${round(p.y)}`).join(" ") +
                ` L${round(run[run.length - 1]!.x)} ${base} Z `;
        }
        run = [];
    };
    for (const p of series) {
        if (p.latencyMs === null) flush();
        else run.push({ x: x(p.t), y: y(p.latencyMs) });
    }
    flush();

    const yTicks = [0, 0.5, 1].map((f) => ({
        y: round(y(max * f)),
        label: `${Math.round(max * f)}`,
    }));
    const xTicks = [0, 6, 12, 18, 24].map((hoursAgo) => ({
        x: round(x(now - (24 - hoursAgo) * 3_600_000)),
        label: hoursAgo === 24 ? "now" : `-${24 - hoursAgo}h`,
    }));
    return {
        width,
        height,
        line: line.trim(),
        area: area.trim(),
        downs: series.filter((p) => p.down).map((p) => round(x(p.t))),
        yTicks,
        xTicks,
        max,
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
};

/** The cell colour of a 90 day bar: how much of the day was up. */
export function dayTone(uptime: number | null): Tone | "none" {
    if (uptime === null) return "none";
    if (uptime >= 99.9) return "up";
    if (uptime >= 95) return "warn";
    return "down";
}

/** The zone this browser is in, the sensible start for a maintenance window's clock. */
export const browserZone = (): string => {
    try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    } catch {
        return "UTC";
    }
};

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const WEEKDAY_CHOICES = WEEKDAYS.map((label, i) => ({ value: String(i), label }));

/** A window's schedule in a sentence. */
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

/** The badges of a monitor: a title, its address and the Markdown and HTML that show it. */
export const BADGES = [
    ["Status", "status"],
    ["Uptime, 24 hours", "uptime/24h"],
    ["Uptime, 7 days", "uptime/7d"],
    ["Uptime, 30 days", "uptime/30d"],
    ["Response time", "response-time"],
] as const;

export function badgeSnippets(origin: string, token: string, name: string) {
    return BADGES.map(([title, path]) => {
        const url = `${origin}/badge/${token}/${path}.svg`;
        return {
            title,
            url,
            markdown: `![${name} ${title.toLowerCase()}](${url})`,
            html: `<img src="${url}" alt="${name.replace(/[<>&"]/g, "")} ${title.toLowerCase()}">`,
        };
    });
}

/** How a certificate's remaining time reads on a status page. */
export const certNote = (days: number | null): string | null =>
    days === null
        ? null
        : days < 0
          ? "Certificate expired"
          : `Certificate expires in ${days} ${days === 1 ? "day" : "days"}`;
