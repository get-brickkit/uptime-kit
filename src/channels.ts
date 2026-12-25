import {
    CHANNEL_SPECS,
    PUBLIC_FIELDS,
    SIGNING_FIELD,
    type ChannelConfig,
    type ChannelKind,
} from "../web/shared/channel-kinds";
import { redactUrl } from "./logic";

export type { ChannelConfig, ChannelKind };

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const HEADER_NAME = /^[A-Za-z0-9-]{1,100}$/;
const FORBIDDEN_HEADERS = new Set(["host", "content-length", "transfer-encoding", "connection"]);

const APPRISE_KEY = /^[\w-]{1,128}$/;
/**
 * One URL and no more, as Apprise 2.4.0 reads it (`parse_urls`): it starts another URL where spaces, `,` or `;` come
 * before letters or digits and `://`, and skips the one it cannot read. Its spaces include some control characters,
 * and its letters include İ and ı.
 */
export const APPRISE_URL = /^(?!.*[,;][a-z0-9İı]+:\/\/)[a-z0-9]+:\/\/[^\s\p{Cc}]+$/iu;
export const appriseUrls = (text: string) =>
    text
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);

function appriseProblem({ server = "", key, tag, urls, login }: ChannelConfig): string | null {
    // The server address is shown to the team, so it may not carry a secret.
    const at = URL.canParse(server) ? new URL(server) : null;
    if (at && (at.username || at.password || at.search || at.hash))
        return "Give the server address without a login or a query";
    if (!key === !urls) return "Give a configuration key or Apprise URLs, one of the two";
    if (tag && !key) return "A tag only works with a configuration key";
    if (key && !APPRISE_KEY.test(key))
        return "A configuration key holds letters, digits, - and _, at most 128";
    const lines = appriseUrls(urls ?? "");
    if (lines.length > 20 || !lines.every((line) => APPRISE_URL.test(line)))
        return "Write one Apprise URL per line, such as discord://id/token (at most 20)";
    if (login && !login.includes(":")) return "Write the login as user:password";
    return null;
}

export const maskEmail = (value: string) => {
    const at = value.lastIndexOf("@");
    return at < 1 ? "" : `${value[0]}***${value.slice(at)}`;
};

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

export const renderTemplate = (template: string, values: Record<string, string>) =>
    template.replace(PLACEHOLDER, (_, key: string) =>
        JSON.stringify(values[key] ?? "").slice(1, -1),
    );

export function maskValue(name: string, value: string): string {
    if (value === "") return "";
    if (PUBLIC_FIELDS.has(name)) return value;
    if (name === "url") return redactUrl(value, true) || "…";
    if (name === "urls")
        return (
            appriseUrls(value)
                .map((u) => `${u.split("://")[0]}://…`)
                .join(", ") || "…"
        );
    if (name === "email") return maskEmail(value) || "…";
    if (name === "headers")
        return (parseHeaderLines(value) ?? []).map(([n]) => n).join(", ") || "…";
    return value.length > 8 ? `…${value.slice(-4)}` : "…";
}

export const maskConfig = (config: ChannelConfig): ChannelConfig =>
    Object.fromEntries(Object.entries(config).map(([k, v]) => [k, maskValue(k, String(v))]));

export function normalizeConfig(
    kind: ChannelKind,
    input: Record<string, unknown>,
    keep: ChannelConfig = {},
): { config: ChannelConfig; problem: null } | { config: null; problem: string } {
    const config: ChannelConfig = {};
    if (kind === "apprise") {
        // A key and URLs are two ways to send, so giving one drops the saved other.
        const given = (name: string) => String(input[name] ?? "").trim() !== "";
        if (given("key")) keep = { ...keep, urls: "" };
        if (given("urls")) keep = { ...keep, key: "", tag: "" };
    }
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
    if (kind === "apprise") {
        const problem = appriseProblem(config);
        if (problem) return { config: null, problem };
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

export const addressesOf = (kind: ChannelKind, config: ChannelConfig): string[] =>
    CHANNEL_SPECS[kind].fields
        .filter((f) => f.input === "url")
        .flatMap((f) => config[f.name] ?? []);
