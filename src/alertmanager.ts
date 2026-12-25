/**
 * What Alertmanager sends to a webhook (version 4), which of its alerts a monitor counts, and how a later or
 * late call changes what is already known. No database here.
 */
import { Option, Schema } from "effect";
import { MAX_PATTERN, REGEX_TIMEOUT_MS, testRegexAll } from "./regex";

export const MAX_WEBHOOK_BYTES = 2 * 1024 * 1024;
export const MAX_MATCHERS = 20;
/** What the regular expressions of one call may take together, so that twenty slow ones cost no more than two. */
const MATCH_BUDGET_MS = 2 * REGEX_TIMEOUT_MS;
/** How long after a resolved notice a firing one that started before its end is still taken as a late retry. */
export const REOPEN_AFTER_MS = 60_000;

const Status = Schema.Literals(["firing", "resolved"]);
const Text = Schema.Record(Schema.String, Schema.String);
const Webhook = Schema.Struct({
    version: Schema.Literal("4"),
    groupKey: Schema.String,
    status: Status,
    alerts: Schema.Array(
        Schema.Struct({
            status: Status,
            labels: Text,
            annotations: Schema.optional(Text),
            startsAt: Schema.String,
            endsAt: Schema.optional(Schema.String),
            fingerprint: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
        }),
    ),
});
const decode = Schema.decodeUnknownOption(Webhook);

export interface Alert {
    readonly fingerprint: string;
    readonly status: typeof Status.Type;
    readonly name: string;
    readonly summary: string;
    readonly labels: Record<string, string>;
    readonly startsAt: number;
    /** Null while firing: Alertmanager then sends the year 1. */
    readonly endsAt: number | null;
}

// Postgres refuses a NUL byte, and half an emoji in jsonb. A refused write loses the outage it was reporting.
const clean = (text: string) => text.replaceAll("\u0000", "").toWellFormed();
export const cut = (text: string, length: number) => text.slice(0, length).toWellFormed();
const time = (text: string | undefined): number | null => {
    const ms = Date.parse(text ?? "");
    return ms > 0 ? ms : null;
};

/** The alerts of a call, one for each fingerprint, or null when the body is not Alertmanager's. */
export function parseWebhook(body: string): Alert[] | null {
    let json: unknown;
    try {
        json = JSON.parse(body);
    } catch {
        return null;
    }
    const found = Option.getOrNull(decode(json));
    if (!found) return null;
    const alerts = new Map<string, Alert>();
    for (const a of found.alerts) {
        const startsAt = time(a.startsAt);
        if (startsAt === null) return null;
        const labels = Object.fromEntries(
            Object.entries(a.labels).map(([k, v]) => [clean(k), clean(v)]),
        );
        const fingerprint = clean(a.fingerprint);
        alerts.set(fingerprint, {
            fingerprint,
            status: a.status,
            name: cut(labelOf(labels, "alertname") || "alert", 100),
            summary: cut(clean(a.annotations?.summary ?? ""), 300),
            labels,
            startsAt,
            endsAt: a.status === "firing" ? null : time(a.endsAt),
        });
    }
    return [...alerts.values()];
}

const MAX_LABELS = 64;
const MAX_LABEL = 1024;
const MAX_LABEL_CHARS = 8192;

/**
 * The labels stored to match again after the matchers change: all of them, unless an alert carries more than any
 * real one does. Then `first` go in before the rest, and the rest shortest first.
 */
export function keptLabels(
    labels: Record<string, string>,
    first: readonly string[],
): Record<string, string> {
    let size = 0;
    const rank = ([name, value]: readonly [string, string]) =>
        first.includes(name) ? -1 : name.length + value.length;
    return Object.fromEntries(
        Object.entries(labels)
            .map(([name, value]) => [cut(name, MAX_LABEL), cut(value, MAX_LABEL)] as const)
            .sort((a, b) => rank(a) - rank(b))
            .slice(0, MAX_LABELS)
            .filter(([name, value]) => (size += name.length + value.length) <= MAX_LABEL_CHARS),
    );
}

const labelOf = (labels: Record<string, string>, name: string): string =>
    Object.hasOwn(labels, name) ? labels[name]! : "";

export interface Matcher {
    readonly name: string;
    readonly op: "=" | "!=" | "=~" | "!~";
    readonly value: string;
}

const MATCHER =
    /[ \t]*([A-Za-z_:][A-Za-z0-9_:]*)[ \t]*(=~|!~|(?:!=|=)(?![=~]))[ \t]*(?:"((?:[^"\\\n]|\\.)*)"[ \t]*|([^,"\n]+))(?:[,\n]\s*|$)/y;

const anchored = (value: string) => `^(?:${value})$`;
const ESCAPES: Record<string, string> = { '\\"': '"', "\\\\": "\\", "\\n": "\n" };

/** `severity=critical, service=~"api|web"`, with or without braces, or one to a line. A string is what is wrong. */
export function parseMatchers(text: string): Matcher[] | string {
    let rest = text.trim();
    if (rest.startsWith("{") && rest.endsWith("}")) rest = rest.slice(1, -1).trim();
    const matchers: Matcher[] = [];
    MATCHER.lastIndex = 0;
    while (MATCHER.lastIndex < rest.length) {
        const from = MATCHER.lastIndex;
        const found = MATCHER.exec(rest);
        const [, name, op, quoted, bare] = found ?? [];
        const value =
            quoted?.replace(/\\["\\n]/g, (escape) => ESCAPES[escape]!) ?? bare?.trim() ?? "";
        if (!name || !op || (quoted === undefined && value === ""))
            return `Cannot read the matcher "${rest.slice(from, from + 60)}". Write matchers such as severity=critical, service=~"api|web"`;
        if (op === "=~" || op === "!~") {
            if (anchored(value).length > MAX_PATTERN)
                return `A matcher's regular expression is longer than ${MAX_PATTERN - anchored("").length} characters`;
            try {
                new RegExp(value);
                new RegExp(anchored(value));
            } catch {
                return `"${value.slice(0, 60)}" is not a regular expression Wakebird can run`;
            }
        }
        matchers.push({ name, op: op as Matcher["op"], value });
    }
    return matchers.length > MAX_MATCHERS ? `Use at most ${MAX_MATCHERS} matchers` : matchers;
}

export interface Verdict {
    readonly matches: boolean[];
    /** False when a regular expression ran out of time, so the answer is worth asking for again. */
    readonly settled: boolean;
}

/**
 * Which label sets every matcher accepts. A regular expression that runs out of time does not filter: an alert
 * that should have been left out is a smaller mistake than one that goes unreported.
 */
export async function matchLabels(
    matchers: readonly Matcher[],
    sets: readonly Record<string, string>[],
): Promise<Verdict> {
    const keep = sets.map(() => true);
    let settled = true;
    if (sets.length === 0) return { matches: keep, settled };
    const until = performance.now() + MATCH_BUDGET_MS;
    for (const { name, op, value } of matchers) {
        const values = sets.map((labels) => labelOf(labels, name));
        const wanted = op === "=" || op === "=~";
        let accepts: (v: string) => boolean;
        if (op === "=" || op === "!=") accepts = (v) => (v === value) === wanted;
        else {
            const distinct = [...new Set(values)];
            const left = until - performance.now();
            const found =
                left > 0
                    ? await testRegexAll(
                          anchored(value),
                          distinct,
                          Math.min(REGEX_TIMEOUT_MS, left),
                      )
                    : "slow";
            if (typeof found === "string") {
                console.warn(`[uptime] matcher on ${name} skipped: ${found} regular expression`);
                settled = false;
                continue;
            }
            const hit = new Set(distinct.filter((_, i) => found[i]));
            accepts = (v) => hit.has(v) === wanted;
        }
        values.forEach((v, i) => {
            if (!accepts(v)) keep[i] = false;
        });
    }
    return { matches: keep, settled };
}

export interface Known {
    readonly startsAt: number;
    /** Null while firing. */
    readonly endsAt: number | null;
    /** When the resolved notice arrived. */
    readonly resolvedAt: number | null;
}

/**
 * What an alert becomes when a call mentions it, or null when the call is late and says nothing new. Alertmanager
 * retries, so a call can arrive after one that was sent later: startsAt and endsAt tell them apart.
 */
export function nextAlert(known: Known | undefined, alert: Alert, now: number): Known | null {
    if (alert.status === "firing") {
        const startsAt = Math.max(alert.startsAt, known?.startsAt ?? 0);
        const firing = { startsAt, endsAt: null, resolvedAt: null };
        if (!known || known.endsAt === null) return firing;
        if (alert.startsAt >= known.endsAt) return firing;
        // Alertmanager that lost touch with Prometheus resolves an alert and later fires it again with its old
        // start. A retry of the earlier notice comes within seconds, so after a while this is the alert again.
        // The start can also move back, when two Prometheus replicas are merged, so only time tells.
        const late = now - known.resolvedAt! < REOPEN_AFTER_MS;
        return late ? null : firing;
    }
    const endsAt = alert.endsAt ?? now;
    if (!known) return { startsAt: alert.startsAt, endsAt, resolvedAt: now };
    // The end of an earlier run of this alert does not end the one that is firing now.
    if (known.endsAt === null && endsAt <= known.startsAt) return null;
    // A repeated notice keeps its first arrival; the end of a later run has one of its own.
    const again = known.endsAt !== null && alert.startsAt < known.endsAt;
    return {
        startsAt: Math.max(known.startsAt, alert.startsAt),
        endsAt: Math.max(known.endsAt ?? 0, endsAt),
        resolvedAt: again ? known.resolvedAt : now,
    };
}

const listed = (words: readonly string[]) =>
    words.length < 2 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;

/** "HighErrorRate, DiskFull and 3 more", each shown name with its summary when it has one. */
export function reasonOf(firing: readonly { name: string; summary: string }[]): string {
    const names = [...new Set(firing.map((a) => a.name))];
    const shown = names.slice(0, 2).map((name) => {
        const summary = firing.find((a) => a.name === name && a.summary !== "")?.summary;
        return summary ? `${name} (${cut(summary, 80)})` : name;
    });
    const more = names.length - shown.length;
    // The names give way to the length limit, never the count of those not shown.
    const rest = more > 0 ? ` and ${more} more` : "";
    return cut(more > 0 ? shown.join(", ") : listed(shown), 200 - rest.length) + rest;
}
