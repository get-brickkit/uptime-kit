/**
 * What Alertmanager sends to a webhook (version 4), which of its alerts a monitor counts, and how a later or
 * late call changes what is already known. No database here.
 */
import { Option, Schema } from "effect";
import { storable } from "./logic";
import { MAX_PATTERN, REGEX_TIMEOUT_MS, testRegexAll } from "./regex";

export const MAX_WEBHOOK_BYTES = 2 * 1024 * 1024;
export const MAX_MATCHERS = 20;
/** What the regular expressions of one call may take together, so that twenty slow ones cost no more than two. */
const MATCH_BUDGET_MS = 2 * REGEX_TIMEOUT_MS;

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

export const cut = (text: string, length: number) => storable(text.slice(0, length));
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
            Object.entries(a.labels).map(([k, v]) => [storable(k), storable(v)]),
        );
        const fingerprint = storable(a.fingerprint);
        alerts.set(fingerprint, {
            fingerprint,
            status: a.status,
            name: cut(labelOf(labels, "alertname") || "alert", 100),
            summary: cut(storable(a.annotations?.summary ?? ""), 300),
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
    /[ \t]*([A-Za-z_:][A-Za-z0-9_:]*)[ \t]*(=~|!~|(?:!=|=)(?![=~]))[ \t]*(?:"((?:[^"\\\n]|\\.)*)"[ \t\r]*|([^,"\n]+))(?:[,\n]\s*|$)/y;

const anchored = (value: string) => `^(?:${value})$`;

// RE2 takes a backslash before any punctuation, this engine only before its own, so the rest go by number.
const inEngine = (value: string) =>
    value.replace(/\\\\|\\([ !"#%&',:;<=>@_`~-])/g, (pair, char: string | undefined) =>
        char === undefined ? pair : `\\u{${char.charCodeAt(0).toString(16)}}`,
    );

/** Why RE2 syntax this engine does not have is refused, in words. */
const NOT_HERE: readonly (readonly [RegExp, string])[] = [
    [/\[\[:/, "Write \\p{L}, \\d or a range such as [a-z], not a class such as [[:alpha:]]"],
    [/\\[pP](?!\{)/, "Write a Unicode class with braces, as \\p{L}"],
    [/\\[Az]/, "The whole value is matched already, so leave out \\A and \\z"],
    [/\\[QE]/, "Escape each character on its own, without \\Q and \\E"],
];

const regexProblem = (value: string): string | null => {
    const source = inEngine(value);
    if (anchored(value).length > MAX_PATTERN)
        return `A matcher's regular expression is longer than ${MAX_PATTERN - anchored("").length} characters`;
    try {
        // Alone first: `a)|(b` would otherwise close the anchoring group and compile.
        new RegExp(source, "u");
        new RegExp(anchored(source), "u");
        return null;
    } catch (cause) {
        const plain = value.replaceAll("\\\\", "");
        const why =
            NOT_HERE.find(([syntax]) => syntax.test(plain))?.[1] ?? (cause as Error).message;
        return `"${value.slice(0, 60)}" is not a regular expression Wakebird can run. ${why}`;
    }
};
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
        // Alertmanager only warns, and reads it all as one value, which then matches no alert.
        if (quoted === undefined && /\s/.test(value))
            return `Is a comma missing in "${rest.slice(from, from + 60).trim()}"? Separate matchers with commas, or put a value that has a space in quotes`;
        const problem = op === "=~" || op === "!~" ? regexProblem(value) : null;
        if (problem) return problem;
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
                          anchored(inEngine(value)),
                          distinct,
                          Math.min(REGEX_TIMEOUT_MS, left),
                          "u",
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
    /** When the resolved notice arrived. Null with an `endsAt`: a firing notice followed it, and is held. */
    readonly resolvedAt: number | null;
    /** The latest end a resolved notice gave, as it was sent: that is how the same notice is known again. */
    readonly sentEndsAt: number | null;
}

/**
 * What an alert becomes when a call mentions it, or null when the call says nothing new. Alertmanager retries,
 * so a call can arrive after one that was sent later: startsAt and endsAt tell them apart where they can.
 */
export function nextAlert(known: Known | undefined, alert: Alert, now: number): Known | null {
    // A start in the future is a clock that runs ahead. Kept, it would outlast every resolved notice.
    const began = Math.min(alert.startsAt, now);
    const sentEndsAt = known?.sentEndsAt ?? null;
    if (alert.status === "firing") {
        const startsAt = Math.max(began, known?.startsAt ?? 0);
        // `endsAt` is capped to our clock and `alert.startsAt` is the sender's, so the sender's end counts too.
        if (
            !known ||
            known.endsAt === null ||
            alert.startsAt >= Math.max(known.endsAt, sentEndsAt ?? 0)
        )
            return { startsAt, endsAt: null, resolvedAt: null, sentEndsAt };
        // A retry of an earlier call, or the alert back again: Alertmanager that lost touch with Prometheus
        // resolves and then fires with the old start. They look the same, and a missed alert is the worse
        // mistake, so it is held for a moment and then counts, unless a newer resolved notice comes.
        return known.resolvedAt === null
            ? null
            : { startsAt, endsAt: known.endsAt, resolvedAt: null, sentEndsAt };
    }
    // Stored no later than now, as the start: a resolved notice from a clock ahead must not hide the next one.
    const endsAt = Math.min(alert.endsAt ?? now, now);
    if (!known) return { startsAt: began, endsAt, resolvedAt: now, sentEndsAt: alert.endsAt };
    // The notice already heard, said again after the alert came back: it ends nothing new.
    const firingSince = known.endsAt === null || known.resolvedAt === null;
    if (firingSince && alert.endsAt !== null && alert.endsAt === known.sentEndsAt) return null;
    // The end of an earlier run of this alert does not end the one that is firing now.
    if (known.endsAt === null && endsAt < known.startsAt) return null;
    // Nor does the notice that was already heard cancel a firing one held since.
    if (known.endsAt !== null && known.resolvedAt === null && endsAt <= known.endsAt) return null;
    return {
        startsAt: Math.max(known.startsAt, began),
        endsAt: Math.max(known.endsAt ?? 0, endsAt),
        resolvedAt: known.resolvedAt ?? now,
        // The latest, not the last to arrive: an older notice can be retried after a newer one.
        sentEndsAt: Math.max(sentEndsAt ?? 0, alert.endsAt ?? 0) || null,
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
