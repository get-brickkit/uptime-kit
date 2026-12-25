import { REGEX_TIMEOUT_MS, testRegex } from "./regex";
import type { LocationRule } from "../web/shared/locations";
import { MIN_INTERVAL_SEC } from "../web/shared/logic";
import { meanLatency, meanTiming } from "../web/shared/timing";
import type { Outcome } from "./check";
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

const listNames = (names: readonly string[]) =>
    names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/**
 * One verdict from what each location saw. Only the locations that answered vote, and "most" is more than half
 * of them. Figures come from the locations on the verdict's side.
 */
export function combine(
    rule: LocationRule,
    reports: readonly { name: string; outcome: Outcome }[],
): Outcome {
    const failed = reports.filter((r) => !r.outcome.ok);
    const passed = reports.filter((r) => r.outcome.ok);
    const down =
        rule === "any"
            ? failed.length > 0
            : rule === "all"
              ? failed.length === reports.length
              : failed.length * 2 > reports.length;
    const side = (down ? failed : passed).map((r) => ({ ...r.outcome, ...r.outcome.timing }));
    const why = (o: Outcome) => o.error ?? "check failed";
    const days = reports.flatMap((r) => r.outcome.certDaysLeft ?? []);
    const errors = [...new Set(failed.map((r) => why(r.outcome)))];
    return {
        ok: !down,
        status: side[0]?.status ?? null,
        latencyMs: meanLatency(side),
        certDaysLeft: days.length === 0 ? null : Math.min(...days),
        timing: meanTiming(side),
        error: !down
            ? null
            : `Down from ${listNames(failed.map((r) => r.name))}${
                  passed.length === 0 ? "" : `, up from ${listNames(passed.map((r) => r.name))}`
              }: ${
                  errors.length === 1
                      ? errors[0]
                      : failed.map((r) => `${r.name}: ${why(r.outcome)}`).join("; ")
              }`,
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

export const errorMessage = (cause: unknown): string => {
    const message = cause instanceof Error ? cause.message : String(cause);
    return message.slice(0, 200);
};

export { inMaintenance, type Window } from "../web/shared/maintenance";

export const pickOrg = <M extends { orgId: string }>(
    memberships: readonly M[],
    active: string | null | undefined,
): M | undefined => memberships.find((m) => m.orgId === active) ?? memberships[0];

export const targetOf = (m: { type: string; url: string; host: string; port: number }): string =>
    m.type === "tcp"
        ? `${m.host}:${m.port}`
        : m.type === "ping" || m.type === "dns"
          ? m.host
          : m.type === "push"
            ? "push"
            : redactUrl(m.url);
