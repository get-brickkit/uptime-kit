import { REGEX_TIMEOUT_MS, testRegex } from "./regex";
import { MIN_INTERVAL_SEC } from "../web/shared/logic";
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

export const errorMessage = (cause: unknown): string => {
    const message = cause instanceof Error ? cause.message : String(cause);
    return message.slice(0, 200);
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
