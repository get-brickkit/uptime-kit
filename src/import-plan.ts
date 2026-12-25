import type { ChannelConfig, ChannelKind } from "../web/shared/channel-kinds";
import { isFraming } from "../web/shared/address";
import { MAX_CSS_BYTES } from "./pages";
import type { MaintenanceKind, PageTheme } from "./schema";
import type { MonitorSpec } from "./writes";

export const SOURCES = ["uptime-kuma", "gatus", "checkmate"] as const;
export type ImportSource = (typeof SOURCES)[number];

export interface PlanMonitor {
    ref: string;
    spec: MonitorSpec;
    paused?: boolean;
    channelRefs: string[];
}
export interface PlanChannel {
    ref: string;
    name: string;
    kind: ChannelKind;
    config: ChannelConfig;
    sendOnRecovery: boolean;
}
export interface PlanPage {
    ref?: string;
    title: string;
    slug?: string;
    description?: string;
    groups: { name: string; monitorRefs: string[] }[];
    theme?: PageTheme;
    footer?: string;
    customCss?: string;
    noindex?: boolean;
    logoUrl?: string;
    domain?: string;
}
export interface PlanWindow {
    title: string;
    kind: MaintenanceKind;
    startsAt?: number;
    endsAt?: number;
    startTime?: string;
    durationMin?: number;
    timezone?: string;
    weekdays?: number[];
    monthDays?: number[];
    activeFrom?: string;
    activeUntil?: string;
    active: boolean;
    monitorRefs: string[];
    /** The refs of the pages that showed it to visitors. */
    shownOn?: string[];
}
export interface PlanDay {
    monitorRef: string;
    day: string;
    total: number;
    up: number;
    latencySum: number;
}
export interface Skipped {
    /** A line is a monitor on a status page. */
    kind: "monitor" | "channel" | "page" | "line" | "window";
    name: string;
    reason: string;
}
export interface Plan {
    source: ImportSource;
    monitors: PlanMonitor[];
    channels: PlanChannel[];
    statusPages: PlanPage[];
    maintenance: PlanWindow[];
    history: PlanDay[];
    warnings: string[];
    skipped: Skipped[];
}
export const emptyPlan = (source: ImportSource): Plan => ({
    source,
    monitors: [],
    channels: [],
    statusPages: [],
    maintenance: [],
    history: [],
    warnings: [],
    skipped: [],
});

export const warn = (plan: Plan, text: string) => {
    if (!plan.warnings.includes(text)) plan.warnings.push(text);
};

export class ImportError extends Error {}

const times = (n: number, name: string) => (n > 1 ? `${n} × ${name}` : name);
/** The names in a row, with one that occurs more than once counted. */
export const counted = (names: readonly string[]) =>
    [...Map.groupBy(names, (name) => name)]
        .map(([name, all]) => times(all.length, name))
        .join(", ");

const CUT = "Longer than Wakebird allows, so the end was cut off";
export const NOT_COMPARED =
    "The expected value cannot be used in Wakebird, so the answer is not compared";
export const SWITCHED_OFF = "it is switched off";
export const NOT_PUBLISHED = "it is not published, and in Wakebird anyone could open it";

/**
 * What an import loses: one warning for each kind of loss, with the names it happened to. The kind and the detail are
 * shown to the team, so neither may hold a value from the file that could be a secret.
 */
export class Losses {
    private readonly kinds = new Map<
        string,
        Map<string, { details: Set<string>; entries: Set<number> }>
    >();
    private entry = 0;
    constructor(readonly plan: Plan) {}

    /** Starts the next entry of the file, so that two of the same name are counted as two. */
    next() {
        this.entry++;
    }

    add(kind: string, name: string, detail?: string) {
        const names = this.kinds.get(kind) ?? new Map();
        const found = names.get(name) ?? { details: new Set(), entries: new Set() };
        if (detail) found.details.add(detail);
        found.entries.add(this.entry);
        this.kinds.set(kind, names.set(name, found));
    }

    cut(value: string, max: number, name: string, what: string) {
        if (value.length > max) this.add(CUT, name, what);
        // Half an emoji at the end is dropped too.
        return value.slice(0, max).replace(/[\ud800-\udbff]$/, "");
    }

    /** CSS is limited in bytes. Half a character at the end is dropped too. */
    css(value: string, name: string) {
        const bytes = Buffer.from(value);
        if (bytes.length <= MAX_CSS_BYTES) return value;
        this.add(CUT, name, "custom CSS");
        return bytes
            .subarray(0, MAX_CSS_BYTES)
            .toString("utf8")
            .replace(/\ufffd+$/, "");
    }

    fit(value: number, lo: number, hi: number, name: string, what: string) {
        const fitted = clamp(value, lo, hi);
        if (fitted !== value)
            this.add(
                "Outside Wakebird's limits, so the nearest allowed value is used",
                name,
                `${what}: ${value} became ${fitted}`,
            );
        return fitted;
    }

    /** Call it once, when everything has been read. */
    report() {
        for (const [kind, names] of this.kinds)
            warn(
                this.plan,
                `${kind}: ${[...names]
                    .map(
                        ([name, { details, entries }]) =>
                            times(entries.size, name) +
                            (details.size ? ` (${[...details].join(", ")})` : ""),
                    )
                    .join(", ")}`,
            );
    }
}

/** Reads a list one entry at a time: an entry that cannot be read is named as left out, and the next one is read. */
export function eachRow(
    losses: Losses,
    kind: Skipped["kind"],
    rows: unknown,
    nameOf: (row: Record<string, any>) => unknown,
    read: (row: Record<string, any>, index: number) => void,
    listName = `Every ${kind}`,
) {
    const { plan } = losses;
    if (rows === undefined || rows === null) return;
    if (!Array.isArray(rows)) {
        plan.skipped.push({ kind, name: listName, reason: "the list could not be read" });
        return;
    }
    for (const [i, row] of rows.entries()) {
        losses.next();
        let name = `Entry ${i + 1}`;
        try {
            if (!isObject(row)) throw new Error("not an object");
            name = str(nameOf(row)).trim() || name;
            read(row, i);
        } catch {
            plan.skipped.push({ kind, name, reason: "it could not be read" });
        }
    }
}

export const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const num = (v: unknown): number | null => {
    const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
    return typeof n === "number" && Number.isFinite(n) ? n : null;
};
export const toNumber = num;
export const str = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v));
export const isObject = (v: unknown): v is Record<string, any> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
/** An object, or the JSON text of one. Nothing at all is an empty object, and what cannot be read is `null`. */
export const readObject = (v: unknown): Record<string, any> | null => {
    if (v === undefined || v === null) return {};
    if (typeof v !== "string") return isObject(v) ? v : null;
    if (v.trim() === "") return {};
    try {
        const parsed: unknown = JSON.parse(v);
        return parsed === null ? {} : isObject(parsed) ? parsed : null;
    } catch {
        return null;
    }
};
/** An array, or the JSON text of one, by the same rules. */
export const readArray = (v: unknown): unknown[] | null => {
    if (v === undefined || v === null || v === "") return [];
    if (Array.isArray(v)) return v;
    try {
        const parsed: unknown = JSON.parse(str(v));
        return parsed === null ? [] : Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
};
export const bool = (v: unknown) => v === true || v === 1 || v === "1" || v === "true";

const UNITS: Record<string, number> = { ms: 0.001, s: 1, m: 60, h: 3600, d: 86_400 };
export const durationSec = (v: unknown): number | null => {
    if (typeof v === "number") return Number.isFinite(v) ? v : null;
    const text = str(v).trim();
    if (text.length > 50) return null;
    if (/^\d+(\.\d+)?$/.test(text)) return Number(text);
    const parts = [...text.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d)/g)];
    if (parts.length === 0 || parts.map((p) => p[0]).join("") !== text) return null;
    return parts.reduce((sum, p) => sum + Number(p[1]) * UNITS[p[2]!]!, 0);
};

/** Wakebird has no `<=` and `>=`. The next whole number keeps every value that passed before, and so gives no false alarm. */
export const withoutEqual = (op: string, expected: string): [op: string, expected: string] => {
    const n = num(expected);
    if (n === null || (op !== "<=" && op !== ">=")) return [op, expected];
    return op === "<=" ? ["<", String(Math.floor(n) + 1)] : [">", String(Math.ceil(n) - 1)];
};

const HEX = /^#[0-9a-fA-F]{6}$/;
const NAMED: Record<string, string> = {
    grey: "#6b7280",
    red: "#dc2626",
    orange: "#ea580c",
    green: "#16a34a",
    blue: "#2563eb",
    indigo: "#4f46e5",
    purple: "#9333ea",
    pink: "#db2777",
};
export const tagColor = (color: unknown) => {
    const text = str(color).trim();
    return HEX.test(text) ? text : (NAMED[text.toLowerCase()] ?? "#6b7280");
};

type Header = { name: string; value: string };
const HEADER_NAME = /^[A-Za-z0-9-]{1,100}$/;
/** `extra` holds what the old tool sent by itself. A header of the same name in the list wins, as it did there. */
export function headerList(
    losses: Losses,
    monitor: string,
    raw: unknown,
    extra: readonly Header[] = [],
): Header[] {
    const object = Array.isArray(raw) ? null : readObject(raw);
    if (!Array.isArray(raw) && object === null)
        losses.add("The request headers could not be read and were left out", monitor);
    const given: Header[] = Array.isArray(raw)
        ? raw.map((h) => ({ name: str(h?.name ?? h?.key), value: str(h?.value) }))
        : Object.entries(object ?? {}).map(([name, v]) => ({ name, value: str(v) }));
    const has = (name: string) => given.some((h) => h.name.toLowerCase() === name.toLowerCase());
    const pairs = [...extra.filter((h) => !has(h.name)), ...given];
    const ok = pairs.filter(({ name }) => HEADER_NAME.test(name) && !isFraming(name));
    if (ok.length < pairs.length)
        losses.add("A header with a name Wakebird cannot send was dropped", monitor);
    if (ok.length > 20) losses.add("Only the first 20 headers were kept", monitor);
    return ok
        .slice(0, 20)
        .map(({ name, value }) => ({ name, value: losses.cut(value, 2000, monitor, "a header") }));
}

export function previewOf(plan: Plan) {
    // An address can hold a login or a key.
    const target = (s: MonitorSpec) =>
        (s.url ?? (s.type === "push" ? "push" : ""))
            .replace(/[?#].*$/s, "")
            .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, "$1");
    return {
        source: plan.source,
        counts: {
            monitors: plan.monitors.length,
            channels: plan.channels.length,
            pages: plan.statusPages.length,
            windows: plan.maintenance.length,
            historyDays: plan.history.length,
        },
        monitors: plan.monitors.map((m) => ({
            name: m.spec.name ?? "",
            type: m.spec.type ?? (/^tcp:/i.test(m.spec.url ?? "") ? "tcp" : "http"),
            target: target(m.spec),
            group: m.spec.group ?? "",
        })),
        channels: plan.channels.map((c) => ({ name: c.name, kind: c.kind })),
        pages: plan.statusPages.map((p) => ({
            title: p.title,
            groups: p.groups.length,
            domain: p.domain ?? "",
        })),
        windows: plan.maintenance.map((w) => ({ title: w.title, kind: w.kind })),
        warnings: plan.warnings,
        skipped: plan.skipped,
    };
}
export type ImportPreview = ReturnType<typeof previewOf>;

export interface ImportReport {
    created: { monitors: number; channels: number; pages: number; windows: number };
    skipped: { kind: string; name: string; reason: string }[];
    errors: { kind: string; name: string; error: string }[];
    warnings: string[];
    pushUrls: { name: string; url: string }[];
    domains: { page: string; domain: string; record: string; value: string }[];
}
