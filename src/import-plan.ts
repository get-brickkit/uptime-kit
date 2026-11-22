import type { ChannelConfig, ChannelKind } from "./channel-kinds";
import type { MaintenanceKind, PageTheme } from "./schema";
import type { MonitorSpec } from "./writes";

/**
 * What every importer produces: one normalized plan, free of the source's ids. Items point at each other by `ref`
 * (a monitor's channels, a page's groups, a window's monitors), and `applyImport` turns refs into new ids.
 */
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
}
/** One monitor's day, as `daily_stats` holds it. */
export interface PlanDay {
    monitorRef: string;
    day: string;
    total: number;
    up: number;
    latencySum: number;
}
export interface Skipped {
    kind: "monitor" | "channel" | "page" | "window";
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

/** Something the person must know about, said once however many items hit it. */
export const warn = (plan: Plan, text: string) => {
    if (!plan.warnings.includes(text)) plan.warnings.push(text);
};

/** The file is not what the source writes: a sentence for the person, not a stack. */
export class ImportError extends Error {}

export const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const num = (v: unknown): number | null => {
    const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
    return typeof n === "number" && Number.isFinite(n) ? n : null;
};
export const toNumber = num;
export const str = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v));
export const isObject = (v: unknown): v is Record<string, any> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
/** A JSON text (or an object already) as an object; anything else is empty. */
export const objectOf = (v: unknown): Record<string, any> => {
    if (isObject(v)) return v;
    if (typeof v !== "string" || v.trim() === "") return {};
    try {
        const parsed = JSON.parse(v);
        return isObject(parsed) ? parsed : {};
    } catch {
        return {};
    }
};
export const bool = (v: unknown) => v === true || v === 1 || v === "1" || v === "true";

const UNITS: Record<string, number> = { ms: 0.001, s: 1, m: 60, h: 3600, d: 86_400 };
/** `30s`, `1m`, `1m30s`, `2h`, a bare number of seconds: seconds, or null when it is not a duration. */
export const durationSec = (v: unknown): number | null => {
    if (typeof v === "number") return Number.isFinite(v) ? v : null;
    const text = str(v).trim();
    if (/^\d+(\.\d+)?$/.test(text)) return Number(text);
    const parts = [...text.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d)/g)];
    if (parts.length === 0 || parts.map((p) => p[0]).join("") !== text) return null;
    return parts.reduce((sum, p) => sum + Number(p[1]) * UNITS[p[2]!]!, 0);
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

const HEADER_NAME = /^[A-Za-z0-9-]{1,100}$/;
/** A header map or list as the pairs a monitor holds, without names the server would refuse. */
export function headerList(
    plan: Plan,
    monitor: string,
    raw: unknown,
): { name: string; value: string }[] {
    const pairs: [string, string][] = Array.isArray(raw)
        ? raw.map((h) => [str(h?.name ?? h?.key), str(h?.value)] as [string, string])
        : Object.entries(objectOf(raw)).map(([k, v]) => [k, str(v)] as [string, string]);
    const ok = pairs.filter(([name]) => HEADER_NAME.test(name));
    if (ok.length < pairs.length)
        warn(plan, `${monitor}: a header with a name Uptime Kit cannot send was dropped`);
    if (ok.length > 20) warn(plan, `${monitor}: only the first 20 headers were kept`);
    return ok.slice(0, 20).map(([name, value]) => ({ name, value: value.slice(0, 2000) }));
}

/** What a person sees before agreeing: counts and names, never a secret. */
export function previewOf(plan: Plan) {
    const target = (s: MonitorSpec) => s.url ?? (s.type === "push" ? "push" : "");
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
            type: m.spec.type ?? "http",
            target: target(m.spec).replace(/\?.*$/, ""),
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
    /** What was left as it was: a monitor already there, a channel that matched one, history of a monitor not made. */
    skipped: { kind: string; name: string; reason: string }[];
    errors: { kind: string; name: string; error: string }[];
    warnings: string[];
    /** The address a push monitor's job must now call. */
    pushUrls: { name: string; url: string }[];
    /** A custom domain still needs its TXT record before it serves the page. */
    domains: { page: string; domain: string; record: string; value: string }[];
}
