import { isHost, samePlace } from "./shared/address";
import { CHANNEL_SPECS, SIGNING_FIELD, type ChannelKind } from "./shared/channel-kinds";
import type { SavedMonitor } from "./commands";
import type { Channel, MonitorView, StatusPage } from "./schemas";
import { hasLocations, isLocated, SERVER_LOCATION } from "./shared/locations";
import { HEX_PATTERN } from "./shared/color";
import { MIN_INTERVAL_SEC } from "./shared/logic";
import { MAX_FOLLOWED } from "./shared/status-page";
import { hasSetting, isMonitorType, MONITOR_KINDS } from "./shared/monitor-types";
import { browserZone, fromLocalInput } from "./domain";

export type Fields = Readonly<Record<string, string>>;
export type Picks = Readonly<Record<string, readonly string[]>>;
export type Built<T> = { ok: true; value: T } | { ok: false; error: string };

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

const int = (raw: string | undefined, label: string, min: number, max: number) => {
    const n = Number(raw);
    return raw === undefined || raw.trim() === "" || !Number.isInteger(n) || n < min || n > max
        ? fail(`${label} must be a whole number from ${min} to ${max}`)
        : ({ ok: true, value: n } as const);
};

export function invitePayload(
    fields: Fields,
    organizationId: string,
): Built<Record<string, unknown>> {
    const email = (fields["team.email"] ?? "").trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail("Enter the email address to invite");
    return { ok: true, value: { email, role: fields["team.role"] || "member", organizationId } };
}

export const KEY_ACCESS = [
    ["read", "Read only"],
    ["write", "Read and write"],
] as const;

export const KEY_EXPIRY = [
    ["never", "Never"],
    ["30", "30 days"],
    ["90", "90 days"],
] as const;

export function apiKeyPayload(
    fields: Fields,
): Built<{ name: string; access: "read" | "write"; expiresInDays?: number }> {
    const name = (fields["apikey.name"] ?? "").trim();
    if (name === "") return fail("Name the key, so you know where it is used");
    if (name.length > 60) return fail("Use 60 characters or fewer for the name");
    const days = fields["apikey.expiry"] || "never";
    const expiry = KEY_EXPIRY.some(([value]) => value === days) ? days : "never";
    return {
        ok: true,
        value: {
            name,
            access: fields["apikey.access"] === "write" ? "write" : "read",
            ...(expiry === "never" ? {} : { expiresInDays: Number(expiry) }),
        },
    };
}

export function profilePayload(fields: Fields, current: string): Built<{ name: string }> {
    const name = (fields["profile.name"] ?? current).trim();
    return name === "" ? fail("Enter your name") : { ok: true, value: { name } };
}

export function passwordPayload(fields: Fields): Built<Record<string, unknown>> {
    const currentPassword = fields["pw.current"] ?? "";
    const newPassword = fields["pw.next"] ?? "";
    if (currentPassword === "") return fail("Enter your current password");
    if (newPassword.length < 8) return fail("Use at least 8 characters");
    if (newPassword !== (fields["pw.confirm"] ?? "")) return fail("The new passwords do not match");
    return { ok: true, value: { currentPassword, newPassword, revokeOtherSessions: true } };
}

const STATUS_CODES = /^\s*\d{3}(\s*-\s*\d{3})?(\s*,\s*\d{3}(\s*-\s*\d{3})?)*\s*$/;
const DEFAULT_TAG_COLOR = "#64748b";

function parseHeaders(text: string): Built<{ name: string; value: string }[]> {
    const headers: { name: string; value: string }[] = [];
    for (const line of text.split("\n")) {
        if (line.trim() === "") continue;
        const colon = line.indexOf(":");
        const name = colon < 0 ? "" : line.slice(0, colon).trim();
        if (!/^[A-Za-z0-9-]{1,100}$/.test(name))
            return fail("Write each header as Name: value, one per line");
        headers.push({ name, value: line.slice(colon + 1).trim() });
    }
    return headers.length > 20 ? fail("Use at most 20 headers") : { ok: true, value: headers };
}

/** Whether the headers typed may ask for another site: a `Host` line added, removed or given a value. */
export function touchesHost(savedNames: readonly string[], text: string): boolean {
    const typed = parseHeaders(text);
    if (!typed.ok) return false;
    const hosts = typed.value.filter((h) => isHost(h.name));
    return hosts.length !== savedNames.filter(isHost).length || hosts.some((h) => h.value !== "");
}

function parseTags(text: string): Built<{ name: string; color: string }[]> {
    const tags: { name: string; color: string }[] = [];
    for (const part of text.split(",")) {
        if (part.trim() === "") continue;
        const [name = "", color = DEFAULT_TAG_COLOR] = part.split(":").map((x) => x.trim());
        if (name === "" || name.length > 30) return fail("A tag name is 1 to 30 characters");
        if (!/^#[0-9a-fA-F]{6}$/.test(color))
            return fail("Write a tag as name or name:#1d9bf0 (a six digit hex colour)");
        tags.push({ name, color });
    }
    return tags.length > 10 ? fail("Use at most 10 tags") : { ok: true, value: tags };
}

const tagsText = (tags: readonly { name: string; color: string }[]) =>
    tags.map((x) => `${x.name}:${x.color}`).join(", ");

const sameSet = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every((x) => b.includes(x));

export function monitorPayload(
    prefix: string,
    fields: Fields,
    picks: Picks,
    options: { creating: boolean },
): Built<Record<string, unknown>> {
    const f = (name: string) => fields[`${prefix}.${name}`]?.trim() ?? "";
    const chosen = f("type") || "http";
    if (!isMonitorType(chosen)) return fail("Choose what to check");
    const name = f("name");
    if (name === "") return fail("Give the monitor a name");
    const data: Record<string, unknown> = { name };
    if (options.creating) data.type = chosen;

    const { address, source } = MONITOR_KINDS[chosen];
    if (address === "host" || address === "hostPort") {
        const host = f("host");
        if (host === "")
            return fail(
                chosen === "dns"
                    ? "Enter the name to resolve"
                    : `A ${chosen.toUpperCase()} monitor needs a host`,
            );
        data.host = host;
    }
    if (address === "hostPort") {
        const port = int(f("port"), "Port", 1, 65535);
        if (!port.ok) return port;
        data.port = port.value;
    }
    if (address === "url") {
        const url = f("url");
        if (options.creating && url === "") return fail("Enter the address to check");
        if (url !== "") data.url = url;
    }

    if (source === "alerts") {
        const expiry = int(f("alertExpiry") || "24", "Drop after (hours)", 1, 720);
        if (!expiry.ok) return expiry;
        data.matchers = fields[`${prefix}.matchers`]?.trim() ?? "";
        data.alertExpiryHours = expiry.value;
    } else {
        const interval = int(f("interval") || "60", "Interval", MIN_INTERVAL_SEC, 86_400);
        if (!interval.ok) return interval;
        data.intervalSec = interval.value;
        const retries = int(f("retries") || "1", "Retries", 0, 10);
        if (!retries.ok) return retries;
        data.retries = retries.value;
        const timeout = int(f("timeout") || "10", "Timeout", 1, 60);
        if (!timeout.ok) return timeout;
        data.timeoutMs = timeout.value * 1000;
        const retryInterval = int(f("retryInterval") || "0", "Retry interval", 0, 86_400);
        if (!retryInterval.ok) return retryInterval;
        data.retryIntervalSec = retryInterval.value;
    }
    const resend = int(f("resend") || "0", "Reminder", 0, 10_080);
    if (!resend.ok) return resend;
    data.resendMinutes = resend.value;
    const tags = parseTags(f("tags"));
    if (!tags.ok) return tags;
    data.tags = tags.value;
    data.group = f("group");
    data.description = f("description");

    if (hasSetting(chosen, "maxResponse")) {
        const slow = int(f("maxResponse") || "0", "Slowest response (ms)", 0, 60_000);
        if (!slow.ok) return slow;
        data.maxResponseMs = slow.value;
    }
    if (source === "probe") data.invert = f("invert") === "true";

    if (hasSetting(chosen, "request")) {
        const codes = f("statusCodes") || "200-399";
        if (!STATUS_CODES.test(codes)) return fail("Accepted status codes look like 200-299,301");
        data.acceptedStatus = codes.replace(/\s+/g, "");
        data.method = f("method") || "GET";
        const headers = parseHeaders(fields[`${prefix}.headers`] ?? "");
        if (!headers.ok) return headers;
        data.headers = headers.value;
        data.body = fields[`${prefix}.body`] ?? "";
        data.followRedirects = f("followRedirects") !== "false";
    }
    if (hasSetting(chosen, "ignoreTls")) data.ignoreTls = f("ignoreTls") === "true";
    if (hasSetting(chosen, "keyword")) {
        data.keyword = f("keyword");
        data.keywordMode = f("keywordMode") === "exclude" ? "exclude" : "include";
    }
    if (hasSetting(chosen, "json")) {
        data.jsonPath = f("jsonPath");
        data.jsonOp = f("jsonOp") || "==";
        data.jsonExpected = f("jsonExpected");
        if (data.jsonPath !== "" && data.jsonExpected === "")
            return fail("Enter the value the JSON path should have");
    }
    if (hasSetting(chosen, "dnsRecord")) {
        data.dnsType = f("dnsType") || "A";
        data.dnsServer = f("dnsServer");
    }
    if (hasSetting(chosen, "certWarn")) {
        const days = int(f("certWarn") || "14", "Warn under (days)", 1, 365);
        if (!days.ok) return days;
        data.certWarnDays = days.value;
    }
    if (hasSetting(chosen, "statusPage")) {
        const components = picks[`${prefix}.components`] ?? [];
        if (components.length > MAX_FOLLOWED)
            return fail(`Choose at most ${MAX_FOLLOWED} components, or none for the whole page`);
        // An edit sends only a choice that was changed: someone else may have made another since the form opened.
        if (options.creating || !sameSet(components, picks[`${prefix}.componentsBefore`] ?? []))
            data.components = components.map((id) => ({ id, name: "" }));
        data.degradedIsDown = f("degradedIsDown") === "true";
    }
    data.channelIds = picks[`${prefix}.channels`] ?? [];
    const places = picks[`${prefix}.locations`];
    if (places !== undefined && hasLocations(chosen)) {
        if (places.length === 0) return fail("Choose at least one location");
        if (places.some((id) => id !== SERVER_LOCATION)) {
            data.locationIds = [...places];
            data.locationRule = f("locationRule") || "most";
        } else if (!options.creating) data.locationIds = [];
    }
    return { ok: true, value: data };
}

/**
 * Without `saved` it is a new channel. With it, only what changed is sent: the server keeps the rest, or drops what
 * does not fit a new setting. `null` takes a setting away.
 */
export function channelPayload(fields: Fields, saved?: Channel): Built<Record<string, unknown>> {
    const get = (key: string) =>
        (fields[`${saved ? "channelset" : "channel"}.${key}`] ?? "").trim();
    const name = get("name");
    const kind = (saved?.kind ?? (get("kind") || "slack")) as ChannelKind;
    if (name === "") return fail("Give the channel a name");
    const config: Record<string, string | null> = {};
    for (const f of CHANNEL_SPECS[kind].fields) {
        const value = get(f.name);
        const kept = saved?.config[f.name];
        // An address is always sent: an old one may have been saved with a login, which the form does not have.
        if (value !== "") {
            if (f.secret || f.input === "url" || value !== kept) config[f.name] = value;
        } else if (kept && (f.secret ? removes(fields, f.name) : !f.required || f.fallback))
            config[f.name] = null;
        else if (f.required && f.fallback === undefined && !(kept && f.secret))
            return fail(`${f.label} is required`);
    }
    if (saved?.config[SIGNING_FIELD] && removes(fields, SIGNING_FIELD))
        config[SIGNING_FIELD] = null;
    const data = { name, config, sendOnRecovery: get("recovery") !== "no" };
    return { ok: true, value: saved ? { id: saved.id, data } : { ...data, kind } };
}

export const removeKey = (name: string) => `channelset.remove.${name}`;
export const removes = (fields: Fields, name: string) =>
    fields[removeKey(name)] === "yes" && !fields[`channelset.${name}`]?.trim();

/** What the edit form starts with. A secret is not in it: the browser only has a hint of it. */
export const channelFields = (c: Channel): Record<string, string> => ({
    "channelset.name": c.name,
    "channelset.recovery": c.sendOnRecovery ? "yes" : "no",
    ...Object.fromEntries(
        CHANNEL_SPECS[c.kind as ChannelKind].fields
            .filter((f) => !f.secret)
            .map((f) => [`channelset.${f.name}`, c.config[f.name] ?? f.fallback ?? ""]),
    ),
});

/**
 * Whether the form names another address, which the saved secrets are not sent to. Only the server knows an address
 * that is itself a secret, so any typed there counts.
 */
export const channelMoved = (fields: Fields, saved: Channel): boolean =>
    CHANNEL_SPECS[saved.kind as ChannelKind].fields.some((f) => {
        if (f.input !== "url") return false;
        const typed = fields[`channelset.${f.name}`]?.trim() ?? "";
        if (f.secret) return typed !== "";
        const next = typed || (f.fallback ?? "");
        return URL.canParse(next) && !samePlace(saved.config[f.name] ?? f.fallback ?? "", next);
    });

export function pagePayload(fields: Fields): Built<Record<string, unknown>> {
    const slug = (fields["page.slug"] ?? "").trim().toLowerCase();
    const title = (fields["page.title"] ?? "").trim();
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug))
        return fail(
            "The address uses lowercase letters, digits and dashes, and starts with a letter or digit",
        );
    if (title === "") return fail("Give the page a title");
    return {
        ok: true,
        value: { slug, title, description: (fields["page.description"] ?? "").trim(), groups: [] },
    };
}

export function draftOf(page: StatusPage, fields: Fields): StatusPage {
    const get = (name: string, saved: string) => fields[`pageset.${page.id}.${name}`] ?? saved;
    const yes = (name: string, saved: boolean) => get(name, saved ? "yes" : "no") === "yes";
    return {
        ...page,
        title: get("title", page.title).trim(),
        slug: get("slug", page.slug).trim().toLowerCase(),
        description: get("description", page.description).trim(),
        logoUrl: get("logo", page.logoUrl).trim(),
        footer: get("footer", page.footer).trim(),
        customCss: get("css", page.customCss),
        theme: get("theme", page.theme),
        design: get("design", page.design),
        brandColor: get("brand", page.brandColor).trim(),
        brandUp: yes("brandUp", page.brandUp),
        corners: get("corners", page.corners),
        width: get("width", page.width),
        history: get("history", page.history),
        headerUrl: get("header", page.headerUrl).trim(),
        showCertExpiry: yes("cert", page.showCertExpiry),
        noindex: yes("noindex", page.noindex),
        emailUpdates: get("email", page.emailUpdates),
    };
}

export function pageSettingsPayload(
    page: StatusPage,
    fields: Fields,
): Built<Record<string, unknown>> {
    const draft = draftOf(page, fields);
    if (draft.title === "") return fail("Give the page a title");
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(draft.slug))
        return fail(
            "The address uses lowercase letters, digits and dashes, and starts with a letter or digit",
        );
    if (draft.logoUrl !== "" && !/^https:\/\/\S+$/.test(draft.logoUrl))
        return fail("The logo address must start with https://");
    if (draft.headerUrl !== "" && !/^https:\/\/\S+$/.test(draft.headerUrl))
        return fail("The header image address must start with https://");
    if (!new RegExp(HEX_PATTERN).test(draft.brandColor))
        return fail("The brand colour is a # and six hex digits, such as #0f766e");
    if (draft.footer.length > 500) return fail("The footer can be 500 characters at most");
    if (new TextEncoder().encode(draft.customCss).length > 10 * 1024)
        return fail("Custom CSS can be 10 KB at most");
    const {
        id,
        groups: _groups,
        domain: _domain,
        domainToken: _token,
        domainVerifiedAt: _verified,
        locked: _locked,
        ...data
    } = draft;
    return { ok: true, value: { id, data } };
}

export function postPayload(pageId: string, fields: Fields): Built<Record<string, unknown>> {
    const title = (fields[`post.${pageId}.title`] ?? "").trim();
    if (title === "") return fail("Give the update a title");
    return {
        ok: true,
        value: {
            pageId,
            title,
            body: (fields[`post.${pageId}.body`] ?? "").trim(),
            severity: fields[`post.${pageId}.severity`] || "info",
        },
    };
}

export function windowPayload(fields: Fields, picks: Picks): Built<Record<string, unknown>> {
    const title = (fields["win.title"] ?? "").trim();
    const kind = fields["win.kind"] || "once";
    if (title === "") return fail("Give the window a title");
    const monitorIds = picks["win.monitors"] ?? [];
    if (monitorIds.length === 0) return fail("Choose at least one monitor");
    const base = { title, kind, monitorIds };
    if (kind === "manual") return { ok: true, value: base };
    if (kind === "once") {
        const start = fromLocalInput(fields["win.start"] ?? "");
        const end = fromLocalInput(fields["win.end"] ?? "");
        if (Number.isNaN(start) || Number.isNaN(end)) return fail("Choose when it starts and ends");
        if (end <= start) return fail("The window must end after it starts");
        return { ok: true, value: { ...base, startsAt: start, endsAt: end } };
    }
    const duration = int(fields["win.duration"] || "60", "Duration (minutes)", 1, 10_080);
    if (!duration.ok) return duration;
    const value: Record<string, unknown> = {
        ...base,
        startTime: fields["win.time"] || "02:00",
        durationMin: duration.value,
        timezone: (fields["win.tz"] ?? "").trim() || browserZone(),
        activeFrom: (fields["win.from"] ?? "").trim() || null,
        activeUntil: (fields["win.until"] ?? "").trim() || null,
    };
    if (kind === "weekly") value.weekdays = (picks["win.weekdays"] ?? []).map(Number);
    if (kind === "monthly") {
        const days = (fields["win.monthDays"] ?? "")
            .split(/[,\s]+/)
            .filter(Boolean)
            .map(Number);
        if (days.length === 0 || days.some((d) => !Number.isInteger(d) || d < 1 || d > 31))
            return fail("Write the days of the month as numbers from 1 to 31, such as 1, 15");
        value.monthDays = days;
    }
    return { ok: true, value };
}

export function signUpPayload(
    fields: Fields,
): Built<{ name: string; email: string; password: string }> {
    const email = (fields["signup.email"] ?? "").trim();
    const password = fields["signup.password"] ?? "";
    const name = (fields["signup.name"] ?? "").trim() || email.split("@")[0] || "";
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail("Enter a valid email address");
    if (password.length < 8) return fail("Use a password of at least 8 characters");
    return { ok: true, value: { name, email, password } };
}

export function setupPayload(
    fields: Fields,
): Built<{ name: string; email: string; password: string; team: string }> {
    const account = signUpPayload({
        "signup.name": fields["setup.name"] ?? "",
        "signup.email": fields["setup.email"] ?? "",
        "signup.password": fields["setup.password"] ?? "",
    });
    return account.ok
        ? {
              ok: true,
              value: { ...account.value, team: (fields["setup.team"] ?? "").trim() },
          }
        : account;
}

export function signInPayload(fields: Fields): Built<{ email: string; password: string }> {
    const email = (fields["signin.email"] ?? "").trim();
    const password = fields["signin.password"] ?? "";
    if (email === "" || password === "") return fail("Enter your email and password");
    return { ok: true, value: { email, password } };
}

export function settingsFields(m: {
    name: string;
    type: string;
    host: string;
    port: number;
    intervalSec: number;
    retries: number;
    timeoutMs: number;
    acceptedStatus: string;
    method: string;
    headerNames: readonly string[];
    body: string;
    ignoreTls: boolean;
    followRedirects: boolean;
    invert: boolean;
    maxResponseMs: number;
    jsonPath: string;
    jsonOp: string;
    jsonExpected: string;
    dnsType: string;
    dnsServer: string;
    retryIntervalSec: number;
    resendMinutes: number;
    description: string;
    tags: readonly { name: string; color: string }[];
    group: string;
    keyword: string;
    keywordMode: string;
    certWarnDays: number;
    locationRule: string;
    matchers: string;
    alertExpiryHours: number;
    degradedIsDown: boolean;
}): Record<string, string> {
    return {
        "set.locationRule": m.locationRule,
        "set.name": m.name,
        "set.type": m.type,
        "set.url": "",
        "set.host": m.host,
        "set.port": m.port ? String(m.port) : "",
        "set.interval": String(m.intervalSec),
        "set.retries": String(m.retries),
        "set.timeout": String(Math.round(m.timeoutMs / 1000)),
        "set.statusCodes": m.acceptedStatus,
        "set.method": m.method,
        "set.headers": m.headerNames.map((n) => `${n}: `).join("\n"),
        "set.body": m.body,
        "set.ignoreTls": String(m.ignoreTls),
        "set.followRedirects": String(m.followRedirects),
        "set.invert": String(m.invert),
        "set.maxResponse": String(m.maxResponseMs),
        "set.jsonPath": m.jsonPath,
        "set.jsonOp": m.jsonOp,
        "set.jsonExpected": m.jsonExpected,
        "set.dnsType": m.dnsType,
        "set.dnsServer": m.dnsServer,
        "set.retryInterval": String(m.retryIntervalSec),
        "set.resend": String(m.resendMinutes),
        "set.description": m.description,
        "set.tags": tagsText(m.tags),
        "set.group": m.group,
        "set.keyword": m.keyword,
        "set.keywordMode": m.keywordMode,
        "set.certWarn": String(m.certWarnDays),
        "set.matchers": m.matchers,
        "set.alertExpiry": String(m.alertExpiryHours),
        "set.degradedIsDown": String(m.degradedIsDown),
    };
}

/** A monitor of the list with what the server answered to an update of it. The next list brings the rest. */
export function withSaved(m: MonitorView, answer: SavedMonitor): MonitorView {
    const { headers, url, pushToken, badgeToken, ...row } = answer;
    const now = { ...m, ...row };
    // Only a monitor with locations can wait for their answers.
    const located = isLocated(now);
    return {
        ...now,
        unchecked: m.unchecked && located,
        undecided: m.undecided && located,
        broken: m.broken.filter((b) => now.locationIds.includes(b.id)),
        target:
            url ||
            (MONITOR_KINDS[row.type].address === "hostPort"
                ? `${row.host}:${row.port}`
                : row.host) ||
            m.target,
        headerNames: headers.map((h) => h.name),
        pushToken: pushToken ?? "",
        badgeToken: badgeToken ?? "",
    };
}

type SavedSmtp = { host: string; port: number; secure: boolean; user: string; from: string };

/** Whether the form names another mail server, which the saved password is not sent to. */
export const smtpMoved = (fields: Fields, saved: SavedSmtp) =>
    (fields["smtp.host"] ?? saved.host).trim().toLowerCase() !== saved.host.toLowerCase() ||
    Number(fields["smtp.port"] ?? saved.port) !== saved.port ||
    ((fields["smtp.secure"] ?? (saved.secure ? "tls" : "starttls")) === "tls") !== saved.secure;

export function smtpPayload(
    fields: Fields,
    saved: SavedSmtp | null,
): Built<Record<string, unknown>> {
    const f = (name: string, fallback: string) => (fields[`smtp.${name}`] ?? fallback).trim();
    const host = f("host", saved?.host ?? "");
    if (host === "") return fail("Enter the mail server's host name");
    const port = int(f("port", String(saved?.port ?? 587)), "Port", 1, 65535);
    if (!port.ok) return port;
    const from = f("from", saved?.from ?? "");
    if (from === "") return fail("Enter the address mail comes from");
    const password = fields["smtp.password"] ?? "";
    const user = f("user", saved?.user ?? "");
    // A new server with no login: say so, or the server asks for the old password again.
    const noLogin = user === "" && saved !== null && smtpMoved(fields, saved);
    return {
        ok: true,
        value: {
            host,
            port: port.value,
            secure: f("secure", saved?.secure ? "tls" : "starttls") === "tls",
            user,
            from,
            ...(password === "" && !noLogin ? {} : { password }),
        },
    };
}
