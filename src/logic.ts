import { REGEX_TIMEOUT_MS, testRegex } from "./regex";
/** The rules of the monitor, as pure functions of plain values. Nothing here touches the database or the network. */
import type { MonitorState } from "./schema";

export const DAY_MS = 86_400_000;
/** The shortest interval a monitor may have. */
export const MIN_INTERVAL_SEC = 20;
/** How long to wait before looking again at a monitor that just failed but is not down yet. */
export const RETRY_MS = MIN_INTERVAL_SEC * 1000;

/** How long past its interval a push monitor may stay quiet before that counts as a missed heartbeat. */
export const PUSH_GRACE_SEC = 10;

export interface Schedulable {
    paused: boolean;
    intervalSec: number;
    /** Seconds between checks while failing but not down yet; 0 or absent is the quick default. */
    retryIntervalSec?: number;
    state: MonitorState;
    failures: number;
    lastCheckedAt: number | null;
}

/** Whether a monitor is due for a check. A failing monitor that is not down yet is looked at again sooner. */
export function isDue(m: Schedulable, now: number): boolean {
    if (m.paused) return false;
    if (m.lastCheckedAt === null) return true;
    const retrying = m.failures > 0 && m.state !== "down";
    const wait = retrying
        ? m.retryIntervalSec
            ? m.retryIntervalSec * 1000
            : Math.min(RETRY_MS, m.intervalSec * 1000)
        : m.intervalSec * 1000;
    return now - m.lastCheckedAt >= wait;
}

/** Whether a push monitor has been quiet for longer than its interval plus the grace. A new one counts from its creation. */
export function pushOverdue(
    m: { paused: boolean; intervalSec: number; lastCheckedAt: number | null; createdAt: number },
    now: number,
): boolean {
    return (
        !m.paused &&
        now - (m.lastCheckedAt ?? m.createdAt) >= (m.intervalSec + PUSH_GRACE_SEC) * 1000
    );
}

/** Whether a down monitor that asked for reminders is owed one. */
export function reminderDue(
    m: { resendMinutes: number; lastAlertAt: number | null },
    since: number,
    now: number,
): boolean {
    return m.resendMinutes > 0 && now - (m.lastAlertAt ?? since) >= m.resendMinutes * 60_000;
}

/** Accepted status codes, as `200-299,301`. Returns the ranges, or null when the text is not that. */
export function parseStatusCodes(text: string): [number, number][] | null {
    const ranges: [number, number][] = [];
    for (const part of text.split(",")) {
        const m = /^\s*(\d{3})\s*(?:-\s*(\d{3}))?\s*$/.exec(part);
        if (!m) return null;
        const lo = Number(m[1]);
        const hi = Number(m[2] ?? m[1]);
        if (lo < 100 || hi > 599 || lo > hi) return null;
        ranges.push([lo, hi]);
    }
    return ranges.length > 0 ? ranges : null;
}

export const statusAccepted = (text: string, status: number): boolean =>
    (parseStatusCodes(text) ?? []).some(([lo, hi]) => status >= lo && status <= hi);

/** One value of a JSON document by a tiny path: dotted keys and `[n]` indexes, `$` optional. */
export function jsonPick(doc: unknown, path: string): { found: boolean; value?: unknown } {
    const steps = path.replace(/^\$\.?/, "").match(/[^.[\]]+|\[\d+\]/g) ?? [];
    let cur: any = doc;
    for (const step of steps) {
        const index = /^\[(\d+)\]$/.exec(step);
        if (index ? !Array.isArray(cur) : cur === null || typeof cur !== "object")
            return { found: false };
        const next = index
            ? cur[Number(index[1])]
            : Object.hasOwn(cur, step)
              ? cur[step]
              : undefined;
        if (next === undefined) return { found: false };
        cur = next;
    }
    return { found: true, value: cur };
}

/** Check a JSON body against `path op expected`. Null when it holds, else what is wrong. */
export async function jsonQueryError(
    body: string,
    path: string,
    op: string,
    expected: string,
): Promise<string | null> {
    let doc: unknown;
    try {
        doc = JSON.parse(body);
    } catch {
        return "the response is not JSON";
    }
    const picked = jsonPick(doc, path);
    if (!picked.found) return `${path} is not in the response`;
    const text = typeof picked.value === "string" ? picked.value : JSON.stringify(picked.value);
    let ok: boolean;
    switch (op) {
        case "==":
            ok = text === expected;
            break;
        case "!=":
            ok = text !== expected;
            break;
        case "contains":
            ok = text.includes(expected);
            break;
        case "<":
            ok = Number(text) < Number(expected);
            break;
        case ">":
            ok = Number(text) > Number(expected);
            break;
        case "regex": {
            const result = await testRegex(expected, text);
            if (result === "invalid") return "the expected value is not a valid regular expression";
            if (result === "slow")
                return `the regular expression took over ${REGEX_TIMEOUT_MS} ms, so it was stopped`;
            ok = result;
            break;
        }
        default:
            return `unknown operator ${op}`;
    }
    return ok ? null : `${path} is ${text.slice(0, 60)}, expected ${op} ${expected}`;
}

export interface Tracked {
    state: MonitorState;
    failures: number;
    retries: number;
}

export type Transition = "down" | "up" | null;

/**
 * What a check does to a monitor. A failure only turns it down once more than
 * `retries` checks in a row have failed. A check made during maintenance
 * changes nothing: it can neither open an incident nor close one.
 */
export function nextState(
    m: Tracked,
    ok: boolean,
    maintenance: boolean,
): { state: MonitorState; failures: number; transition: Transition } {
    if (maintenance) return { state: m.state, failures: m.failures, transition: null };
    if (ok)
        return {
            state: "up",
            failures: 0,
            transition: m.state === "down" ? "up" : null,
        };
    const failures = m.failures + 1;
    if (failures > m.retries)
        return {
            state: "down",
            failures,
            transition: m.state === "down" ? null : "down",
        };
    return { state: m.state, failures, transition: null };
}

/** `up` of `total` as a percentage with two decimals, or null when nothing was checked. */
export function uptimePct(up: number, total: number): number | null {
    return total === 0 ? null : Math.round((up / total) * 10_000) / 100;
}

/** The UTC day of a time, such as `2026-11-23`. */
export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** The last `n` UTC days up to and including the day of `now`, oldest first. */
export function lastDays(now: number, n: number): string[] {
    return Array.from({ length: n }, (_, i) => utcDay(now - (n - 1 - i) * DAY_MS));
}

/**
 * A URL that is safe to show: without credentials (`user:pass@`), query string
 * and fragment, which is where tokens live. With `hidePath`, the path goes too,
 * for webhook URLs that carry their secret in it. A string that is not a URL
 * comes back empty rather than as it was.
 */
export function redactUrl(value: string, hidePath = false): string {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return "";
    }
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    if (hidePath) return `${url.origin}/…`;
    return url.toString();
}

export const errorMessage = (cause: unknown): string => {
    const message = cause instanceof Error ? cause.message : String(cause);
    return message.slice(0, 200);
};

export { inMaintenance, type Window } from "./maintenance";

/** The organization a call works in: the session's choice while the caller is still a member of it, else their oldest membership. */
export const pickOrg = <M extends { orgId: string }>(
    memberships: readonly M[],
    active: string | null | undefined,
): M | undefined => memberships.find((m) => m.orgId === active) ?? memberships[0];

/** What a monitor watches, as shown to people: an address without credentials or query, or `host:port`. */
export const targetOf = (m: { type: string; url: string; host: string; port: number }): string =>
    m.type === "tcp"
        ? `${m.host}:${m.port}`
        : m.type === "ping" || m.type === "dns"
          ? m.host
          : m.type === "push"
            ? "push"
            : redactUrl(m.url);
