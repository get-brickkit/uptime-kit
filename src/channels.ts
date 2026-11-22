import {
    CHANNEL_SPECS,
    PUBLIC_FIELDS,
    SIGNING_FIELD,
    type ChannelConfig,
    type ChannelKind,
} from "./channel-kinds";
import { redactUrl } from "./logic";

export type { ChannelConfig, ChannelKind };

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const HEADER_NAME = /^[A-Za-z0-9-]{1,100}$/;
/** Headers the request line owns. */
const FORBIDDEN_HEADERS = new Set(["host", "content-length", "transfer-encoding", "connection"]);

export const maskEmail = (value: string) => {
    const at = value.lastIndexOf("@");
    return at < 1 ? "" : `${value[0]}***${value.slice(at)}`;
};

/** `Name: value` lines to pairs; null when a line is not one. */
export function parseHeaderLines(text: string): [string, string][] | null {
    const out: [string, string][] = [];
    for (const line of text.split("\n")) {
        if (line.trim() === "") continue;
        const colon = line.indexOf(":");
        const name = colon < 0 ? "" : line.slice(0, colon).trim();
        if (!HEADER_NAME.test(name) || FORBIDDEN_HEADERS.has(name.toLowerCase())) return null;
        out.push([name, line.slice(colon + 1).trim()]);
    }
    return out.length > 20 ? null : out;
}

const PLACEHOLDER = /\{\{\s*(monitor\.name|monitor\.url|event|status|message|time)\s*\}\}/g;

/** Fills a JSON template: each value is escaped as the inside of a JSON string, so a name with a quote cannot break the body. */
export const renderTemplate = (template: string, values: Record<string, string>) =>
    template.replace(PLACEHOLDER, (_, key: string) =>
        JSON.stringify(values[key] ?? "").slice(1, -1),
    );

/** What a value looks like to a client: where it points, or its last four characters. Never enough to use it. */
export function maskValue(name: string, value: string): string {
    if (value === "") return "";
    if (PUBLIC_FIELDS.has(name)) return value;
    if (name === "url") return redactUrl(value, true) || "…";
    if (name === "email") return maskEmail(value) || "…";
    if (name === "headers")
        return (parseHeaderLines(value) ?? []).map(([n]) => n).join(", ") || "…";
    return value.length > 8 ? `…${value.slice(-4)}` : "…";
}

export const maskConfig = (config: ChannelConfig): ChannelConfig =>
    Object.fromEntries(Object.entries(config).map(([k, v]) => [k, maskValue(k, String(v))]));

/**
 * The settings a client sent, cleaned for one kind: unknown names dropped, text trimmed, defaults filled.
 * `keep` is what was saved: an empty value there keeps it, so a form that cannot show a secret can still save.
 * Returns the problem in words instead when something is missing or malformed. Addresses are checked by the caller.
 */
export function normalizeConfig(
    kind: ChannelKind,
    input: Record<string, unknown>,
    keep: ChannelConfig = {},
): { config: ChannelConfig; problem: null } | { config: null; problem: string } {
    const config: ChannelConfig = {};
    for (const f of CHANNEL_SPECS[kind].fields) {
        let value = String(input[f.name] ?? "").trim();
        if (value === "") value = keep[f.name] ?? "";
        if (value === "") value = f.fallback ?? "";
        if (value === "") {
            if (f.required) return { config: null, problem: `${f.label} is required` };
            continue;
        }
        if (value.length > 4000) return { config: null, problem: `${f.label} is too long` };
        if (f.input === "email" && !EMAIL.test(value))
            return { config: null, problem: "An email channel needs an email address" };
        if (f.input === "select" && !f.choices?.some(([v]) => v === value))
            return { config: null, problem: `${f.label} is not one of the choices` };
        config[f.name] = f.input === "url" ? value.replace(/\/+$/, "") : value;
    }
    if (kind === "webhook") {
        if (config.headers && !parseHeaderLines(config.headers))
            return {
                config: null,
                problem: "Write each header as Name: value, one per line (at most 20)",
            };
        if (config.bodyTemplate) {
            try {
                JSON.parse(
                    renderTemplate(config.bodyTemplate, {
                        "monitor.name": "x",
                        "monitor.url": "x",
                        event: "x",
                        status: "x",
                        message: "x",
                        time: "x",
                    }),
                );
            } catch {
                return {
                    config: null,
                    problem:
                        "The body template must be valid JSON once its placeholders are filled",
                };
            }
        }
        const signing = keep[SIGNING_FIELD];
        if (signing) config[SIGNING_FIELD] = signing;
    }
    return { config, problem: null };
}

/** The addresses in a config that outgoing requests will use, to be checked against the SSRF guard. */
export const addressesOf = (kind: ChannelKind, config: ChannelConfig): string[] =>
    CHANNEL_SPECS[kind].fields
        .filter((f) => f.input === "url")
        .flatMap((f) => config[f.name] ?? []);
