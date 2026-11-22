/**
 * When a maintenance window is in effect, as pure functions of plain values.
 * Repeating windows are read on the clock of their own time zone, so "02:00 every Sunday" stays 02:00
 * across daylight saving changes. A window's length is real elapsed time, so on the day the clocks change
 * a two hour window is still two hours, whatever the wall clock says.
 */
import type { MaintenanceKind } from "./schema";

export const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
/** The longest a repeating window may last, in minutes. */
export const MAX_DURATION_MIN = 7 * 24 * 60;
/** How far ahead the next occurrence of a repeating window is looked for. */
const HORIZON_MS = 400 * DAY_MS;

export interface Window {
    startsAt: number;
    endsAt: number;
    monitorIds: readonly string[];
    /** Absent means `once`, so a plain start and end is still a window. */
    kind?: MaintenanceKind;
    startTime?: string;
    durationMin?: number;
    timezone?: string;
    weekdays?: readonly number[];
    monthDays?: readonly number[];
    activeFrom?: string | null;
    activeUntil?: string | null;
    active?: boolean;
    activatedAt?: number;
}

export interface Occurrence {
    startsAt: number;
    /** Null for a manual window: it lasts until it is switched off. */
    endsAt: number | null;
}

// TIME ZONES

const formats = new Map<string, Intl.DateTimeFormat>();
const formatter = (timeZone: string) => {
    let f = formats.get(timeZone);
    if (!f) {
        f = new Intl.DateTimeFormat("en-US", {
            timeZone,
            hourCycle: "h23",
            year: "numeric",
            month: "numeric",
            day: "numeric",
            hour: "numeric",
            minute: "numeric",
            second: "numeric",
        });
        formats.set(timeZone, f);
    }
    return f;
};

export const validTimezone = (timeZone: string): boolean => {
    try {
        formatter(timeZone);
        return true;
    } catch {
        return false;
    }
};

export interface Civil {
    y: number;
    m: number;
    d: number;
}

/** The wall clock of `tz` at the instant `t`. */
const wallClock = (t: number, tz: string) => {
    const p: Record<string, number> = {};
    for (const part of formatter(tz).formatToParts(t))
        if (part.type !== "literal") p[part.type] = Number(part.value);
    return p as {
        year: number;
        month: number;
        day: number;
        hour: number;
        minute: number;
        second: number;
    };
};

/** How far the wall clock of `tz` is ahead of UTC at `t`, in ms. */
const offsetAt = (t: number, tz: string) => {
    const c = wallClock(t, tz);
    return (
        Date.UTC(c.year, c.month - 1, c.day, c.hour, c.minute, c.second) -
        Math.floor(t / 1000) * 1000
    );
};

/** The local calendar date of `tz` at `t`. */
export const civilDate = (t: number, tz: string): Civil => {
    const c = wallClock(t, tz);
    return { y: c.year, m: c.month, d: c.day };
};

/**
 * The instant a wall clock time happens in `tz`. A time that does not exist (the clocks jumped over it)
 * happens when the clocks have caught up, so 02:30 on a spring forward day is 03:30. A time that happens
 * twice (the clocks went back) is its first time.
 */
export const zonedToUtc = (c: Civil, hh: number, mm: number, tz: string): number => {
    const guess = Date.UTC(c.y, c.m - 1, c.d, hh, mm);
    const first = offsetAt(guess, tz);
    const a = guess - first;
    const second = offsetAt(a, tz);
    if (second === first) return a;
    const b = guess - second;
    return offsetAt(b, tz) === second ? b : Math.max(a, b);
};

// CALENDAR

const addDays = (c: Civil, n: number): Civil => {
    const t = new Date(Date.UTC(c.y, c.m - 1, c.d + n));
    return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
};
const weekday = (c: Civil) => new Date(Date.UTC(c.y, c.m - 1, c.d)).getUTCDay();
const daysIn = (c: Civil) => new Date(Date.UTC(c.y, c.m, 0)).getUTCDate();
const key = (c: Civil) =>
    `${String(c.y).padStart(4, "0")}-${String(c.m).padStart(2, "0")}-${String(c.d).padStart(2, "0")}`;

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const realDate = (s: string) => {
    const m = DATE.exec(s);
    if (!m) return false;
    const c = { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
    return key(addDays(c, 0)) === s;
};
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Whether a repeating window starts on this local day. */
const startsOn = (w: Window, c: Civil): boolean => {
    const k = key(c);
    if (w.activeFrom && k < w.activeFrom) return false;
    if (w.activeUntil && k > w.activeUntil) return false;
    switch (w.kind) {
        case "daily":
            return true;
        case "weekly":
            return (w.weekdays ?? []).includes(weekday(c));
        // A day the month does not have (31 in April) falls on the month's last day.
        case "monthly":
            return (w.monthDays ?? []).some((day) => Math.min(day, daysIn(c)) === c.d);
        default:
            return false;
    }
};

// OCCURRENCES

/** The runs of a window that overlap `[from, to]`, in order. A manual window has no runs of its own: see `isActive`. */
export function occurrences(w: Window, from: number, to: number): Occurrence[] {
    if (w.active === false) return [];
    const kind = w.kind ?? "once";
    if (kind === "once")
        return w.startsAt <= to && w.endsAt > from
            ? [{ startsAt: w.startsAt, endsAt: w.endsAt }]
            : [];
    if (kind === "manual")
        return to >= (w.activatedAt ?? 0) ? [{ startsAt: w.activatedAt ?? 0, endsAt: null }] : [];
    const tz = w.timezone ?? "UTC";
    const time = TIME.exec(w.startTime ?? "00:00");
    if (!time) return [];
    const [hh, mm] = [Number(time[1]), Number(time[2])];
    const length = (w.durationMin ?? 0) * MINUTE_MS;
    // A run that began on an earlier day may still be going, so start looking that far back.
    let day = addDays(civilDate(from, tz), -(Math.ceil((w.durationMin ?? 0) / 1440) + 1));
    const last = key(addDays(civilDate(to, tz), 1));
    const out: Occurrence[] = [];
    for (; key(day) <= last; day = addDays(day, 1)) {
        if (!startsOn(w, day)) continue;
        const startsAt = zonedToUtc(day, hh, mm, tz);
        const endsAt = startsAt + length;
        if (startsAt <= to && endsAt > from) out.push({ startsAt, endsAt });
    }
    return out;
}

/** Whether the window is in effect at `t`. */
export function isActive(w: Window, t: number): boolean {
    if (w.active === false) return false;
    if (w.kind === "manual") return true;
    return occurrences(w, t, t).some((o) => o.startsAt <= t && (o.endsAt === null || t < o.endsAt));
}

/** The run in effect at `now`, or the next one: what a status page announces. Null when there is none to come. */
export function currentOrNext(w: Window, now: number): Occurrence | null {
    if (w.active === false) return null;
    if (w.kind === "manual") return { startsAt: w.activatedAt ?? 0, endsAt: null };
    return occurrences(w, now, now + HORIZON_MS).find((o) => o.endsAt! > now) ?? null;
}

/** The moments in `[from, to]` a window began or ended, for a change feed. */
export function transitions(
    w: Window,
    from: number,
    to: number,
): { at: number; event: "maintenance_started" | "maintenance_ended" }[] {
    const out: { at: number; event: "maintenance_started" | "maintenance_ended" }[] = [];
    // A repeating window's history is bounded, so a feed from the beginning of time stays cheap.
    const start =
        w.kind && w.kind !== "once" && w.kind !== "manual"
            ? Math.max(from, to - 90 * DAY_MS)
            : from;
    for (const o of occurrences(w, start, to)) {
        if (o.startsAt >= start && o.startsAt <= to)
            out.push({ at: o.startsAt, event: "maintenance_started" });
        if (o.endsAt !== null && o.endsAt >= start && o.endsAt <= to)
            out.push({ at: o.endsAt, event: "maintenance_ended" });
    }
    return out;
}

/** Whether a monitor is inside a maintenance window at `now`. */
export const inMaintenance = (
    windows: readonly Window[],
    monitorId: string,
    now: number,
): boolean => windows.some((w) => w.monitorIds.includes(monitorId) && isActive(w, now));

// VALIDATION

/** What is wrong with a window, in words, or null. */
export function windowProblem(w: Window): string | null {
    const kind = w.kind ?? "once";
    if (kind === "once") return w.endsAt > w.startsAt ? null : "A window must end after it starts";
    if (kind === "manual") return null;
    if (!TIME.test(w.startTime ?? "")) return "Start time is HH:MM, on a 24 hour clock";
    const minutes = w.durationMin ?? 0;
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_DURATION_MIN)
        return `Duration is 1 to ${MAX_DURATION_MIN} minutes`;
    if (!validTimezone(w.timezone ?? ""))
        return "Time zone is not a known IANA zone, such as Europe/Berlin";
    if (kind === "weekly") {
        const days = w.weekdays ?? [];
        if (days.length === 0 || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6))
            return "Choose at least one weekday";
    }
    if (kind === "monthly") {
        const days = w.monthDays ?? [];
        if (days.length === 0 || days.some((d) => !Number.isInteger(d) || d < 1 || d > 31))
            return "Choose at least one day of the month, 1 to 31";
    }
    for (const date of [w.activeFrom, w.activeUntil])
        if (date && !realDate(date)) return "Dates are YYYY-MM-DD";
    if (w.activeFrom && w.activeUntil && w.activeFrom > w.activeUntil)
        return "The window cannot end before it begins";
    return null;
}
