import { REGEX_TIMEOUT_MS, testRegex } from "./regex";
import type { LocationRule } from "../web/shared/locations";
import { MIN_INTERVAL_SEC } from "../web/shared/logic";
import { meanLatency, meanTiming } from "../web/shared/timing";
import type { Outcome } from "./check";
import { MONITOR_KINDS, unhandled, type MonitorType } from "../web/shared/monitor-types";
import type { MonitorState } from "./schema";

export const DAY_MS = 86_400_000;
export const RETRY_MS = MIN_INTERVAL_SEC * 1000;

export const PUSH_GRACE_SEC = 10;

export interface Schedulable {
    paused: boolean;
    intervalSec: number;
    retryIntervalSec?: number;
    state: MonitorState;
    failures: number;
    lastCheckedAt: number | null;
}

export const retryWait = (m: { intervalSec: number; retryIntervalSec?: number }): number =>
    m.retryIntervalSec ? m.retryIntervalSec * 1000 : Math.min(RETRY_MS, m.intervalSec * 1000);

export function isDue(m: Schedulable, now: number): boolean {
    if (m.paused) return false;
    if (m.lastCheckedAt === null) return true;
    const retrying = m.failures > 0 && m.state !== "down";
    const wait = retrying ? retryWait(m) : m.intervalSec * 1000;
    return now - m.lastCheckedAt >= wait;
}

export function pushOverdue(
    m: { paused: boolean; intervalSec: number; lastCheckedAt: number | null; createdAt: number },
    now: number,
): boolean {
    return (
        !m.paused &&
        now - (m.lastCheckedAt ?? m.createdAt) >= (m.intervalSec + PUSH_GRACE_SEC) * 1000
    );
}

export function reminderDue(
    m: { resendMinutes: number; lastAlertAt: number | null },
    since: number,
    now: number,
): boolean {
    return m.resendMinutes > 0 && now - (m.lastAlertAt ?? since) >= m.resendMinutes * 60_000;
}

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

export async function jsonQueryError(
    body: string,
    path: string,
    op: string,
    expected: string,
): Promise<string | null> {
    let doc: unknown;
    try {
        doc = JSON.parse(body);
    } catch (cause) {
        if (!(cause instanceof SyntaxError)) throw cause;
        return "the response is not JSON";
    }
    const picked = jsonPick(doc, path);
    if (!picked.found) return `${path} is not in the response`;
    let text: string;
    try {
        text = typeof picked.value === "string" ? picked.value : JSON.stringify(picked.value);
    } catch {
        throw new Error(`${path} is nested too deep`);
    }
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
    return ok ? null : `${path} is ${cut(text, 60)}, expected ${op} ${expected}`;
}

export interface Tracked {
    state: MonitorState;
    failures: number;
    retries: number;
}

export type Transition = "down" | "up" | null;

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

export const listNames = (all: readonly string[]) => {
    const names = all.length > 6 ? [...all.slice(0, 5), `${all.length - 5} more`] : all;
    return names.length < 2
        ? names.join("")
        : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
};

/** Discord takes 2,000 characters, and a notice adds the monitor's name and more. */
const MAX_REASON = 1000;

/**
 * One verdict from what each location saw, or null while the `silent` ones, who have a vote and gave no answer,
 * could still change it. "Most" is more than half. Figures come from the locations on the verdict's
 * side, but the certificate's days are the lowest that any location saw.
 */
export function combine(
    rule: LocationRule,
    reports: readonly { name: string; outcome: Outcome }[],
    silent: readonly string[] = [],
): Outcome | null {
    if (reports.length === 0) return null;
    const failed = reports.filter((r) => !r.outcome.ok);
    const passed = reports.filter((r) => r.outcome.ok);
    const votes = reports.length + silent.length;
    const isDown = (failures: number) =>
        rule === "any" ? failures > 0 : rule === "all" ? failures === votes : failures * 2 > votes;
    const down = isDown(failed.length);
    if (down !== isDown(failed.length + silent.length)) return null;
    const side = (down ? failed : passed).map((r) => ({ ...r.outcome, ...r.outcome.timing }));
    const why = (o: Outcome) => o.error ?? "check failed";
    const days = reports.flatMap((r) => r.outcome.certDaysLeft ?? []);
    const errors = [...new Set(failed.map((r) => why(r.outcome)))];
    const where = [
        `Down from ${listNames(failed.map((r) => r.name))}`,
        passed.length > 0 && `up from ${listNames(passed.map((r) => r.name))}`,
        silent.length > 0 && `no answer from ${listNames(silent)}`,
    ].filter(Boolean);
    const reason = `${where.join(", ")}: ${
        errors.length === 1
            ? errors[0]
            : failed.map((r) => `${r.name}: ${why(r.outcome)}`).join("; ")
    }`;
    return {
        ok: !down,
        status: side[0]?.status ?? null,
        latencyMs: meanLatency(side),
        certDaysLeft: days.length === 0 ? null : Math.min(...days),
        timing: meanTiming(side),
        error: !down ? null : shorten(reason, MAX_REASON),
    };
}

export function uptimePct(up: number, total: number): number | null {
    return total === 0 ? null : Math.round((up / total) * 10_000) / 100;
}

export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export function lastDays(now: number, n: number): string[] {
    return Array.from({ length: n }, (_, i) => utcDay(now - (n - 1 - i) * DAY_MS));
}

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

/**
 * Text from outside, as Postgres takes it. It refuses a NUL byte everywhere, and half an emoji, which `slice` can
 * leave, in JSON.
 */
export const storable = (text: string): string => text.replaceAll("\0", "").toWellFormed();

/** At most `length` long, without half an emoji at the end: many services refuse a message that has one. */
export const cut = (text: string, length: number): string =>
    storable(text.slice(0, length).replace(/[\ud800-\udbff]$/, ""));
/** The same, and it shows that something is missing. */
export const shorten = (text: string, length: number): string =>
    text.length > length ? `${cut(text, length - 1)}…` : text;

export const errorMessage = (cause: unknown): string => {
    const message = cause instanceof Error ? cause.message : String(cause);
    return cut(message, 200);
};

export { inMaintenance, isActive, type Window } from "../web/shared/maintenance";

export const pickOrg = <M extends { orgId: string }>(
    memberships: readonly M[],
    active: string | null | undefined,
): M | undefined => memberships.find((m) => m.orgId === active) ?? memberships[0];

export const targetOf = (m: {
    type: MonitorType;
    url: string;
    host: string;
    port: number;
}): string => {
    const { address } = MONITOR_KINDS[m.type];
    switch (address) {
        case "url":
            return redactUrl(m.url);
        case "host":
            return m.host;
        case "hostPort":
            return `${m.host}:${m.port}`;
        case "secret":
            return m.type;
        default:
            return unhandled(address);
    }
};
