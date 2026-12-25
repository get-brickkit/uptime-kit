/**
 * The public status page of another company: what kind it is, what it says, and what that means for a monitor.
 * All of its text is someone else's, so it is cleaned and cut here, once, before anything else sees it.
 */
import { Option, Schema } from "effect";
import {
    ASK_EVERY_SEC,
    PAGE_KINDS,
    READABLE_KINDS,
    UNREADABLE,
    type PageKind,
} from "../web/shared/status-page";
import { errorMessage } from "./logic";
import { guardedRequest, TargetRefused, type Net } from "./ssrf";

export const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_PARTS = 2000;
const MAX_NOTICES = 50;
const MAX_NAME = 100;
const MAX_REASON = 200;
const ASK_EVERY_MS = ASK_EVERY_SEC * 1000;
/** How long the kind of a page is remembered after the last look at it. */
const FORGET_MS = 60 * ASK_EVERY_MS;

/** "outage" is Wakebird's only word for down. "none": the page says nothing, as for a paused monitor. */
export type Status =
    | "operational"
    | "maintenance"
    | "none"
    | "unknown"
    | "degraded"
    | "partial"
    | "outage"
    | "major";

const SEVERITY: Record<Status, number> = {
    operational: 0,
    maintenance: 0,
    none: 0,
    unknown: 0,
    degraded: 1,
    partial: 2,
    outage: 3,
    major: 3,
};

export const STATUS_LABEL: Record<Status, string> = {
    operational: "Operational",
    maintenance: "Maintenance",
    none: "No data",
    unknown: "Unknown",
    degraded: "Degraded performance",
    partial: "Partial outage",
    outage: "Outage",
    major: "Major outage",
};

export interface Part {
    readonly id: string;
    readonly name: string;
    /** The name of the group it is in, or "". */
    readonly group: string;
    /** Set on a group: its members are listed too, so the whole page does not name both. */
    readonly isGroup: boolean;
    readonly status: Status;
}

export interface Page {
    readonly kind: PageKind;
    readonly name: string;
    readonly url: string;
    readonly overall: Status;
    readonly parts: readonly Part[];
    /** Open incidents. `parts` is empty when the page does not say what one affects. */
    readonly notices: readonly { readonly title: string; readonly parts: readonly string[] }[];
}

/** One look at a page. `at` is when it was asked, which can be a while ago. */
export type Look = { readonly at: number } & (
    | { readonly page: Page; readonly latencyMs: number }
    /** `lasting`: asking again would not help, as for an address that is not allowed. */
    | { readonly error: string; readonly lasting?: boolean }
);

export function cutText(text: string, length: number): string {
    if (text.length <= length) return text;
    // Not in the middle of a character, and not after the joiner of an emoji made of several.
    return text
        .slice(0, length - 1)
        .replace(/\p{Surrogate}$/u, "")
        .replace(/[\u200d\s]+$/u, "")
        .concat("…");
}

/**
 * Plain text on one line, for a page as for a chat channel: no control, direction or other hidden characters and no half
 * emoji. The signs that start a tag, a link or a mention become ones that look like them and start nothing. They are
 * not cut out: what is left could start a new one, and "from < 5 s to > 9 s" would lose its middle.
 */
export const plain = (text: string, length = MAX_NAME): string =>
    cutText(
        text
            // First, so that no pattern below ever sees a long text.
            .slice(0, 4 * length)
            .replace(/(?![\u200c\u200d])[\p{Cf}\p{Cs}]/gu, "")
            .replace(/[\p{Cc}\s]+/gu, " ")
            .replaceAll("<", "‹")
            .replaceAll(">", "›")
            .replaceAll("[", "(")
            .replaceAll("]", ")")
            .replaceAll("@", "＠")
            .replaceAll("://", ":⁄⁄")
            .trim(),
        length,
    );

const Str = Schema.String;
const MaybeStr = Schema.optional(Schema.NullOr(Str));

/** The entries of a list that have the shape. One that does not is skipped, and hides nothing the others say. */
const Entries = Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown)));
const valid = <S extends Schema.Codec<any, any>>(
    entry: S,
    entries: readonly unknown[] | null | undefined,
    most: number,
): S["Type"][] => {
    const decode = Schema.decodeUnknownOption(entry);
    return (entries ?? []).slice(0, most).flatMap((e) => Option.toArray(decode(e)));
};

/**
 * What was read of a list that says how things are. With entries and none that can be read, nothing is known: that must
 * not look like a page without trouble.
 */
const known = <A>(entries: readonly unknown[], read: A[]): A[] => {
    if (entries.length > 0 && read.length === 0)
        throw new Error("none of its entries has a shape Wakebird knows");
    return read;
};

const Statuspage = Schema.Struct({
    page: Schema.Struct({ name: Str }),
    status: Schema.Struct({ indicator: Str }),
    components: Schema.Array(Schema.Unknown),
    incidents: Entries,
});
const StatuspageComponent = Schema.Struct({
    id: Str,
    name: Str,
    status: Str,
    group: Schema.optional(Schema.NullOr(Schema.Boolean)),
    group_id: MaybeStr,
});
const StatuspageIncident = Schema.Struct({ name: Str, components: Entries });
const Affected = Schema.Struct({ id: Str });

const InstatusSummary = Schema.Struct({
    page: Schema.Struct({
        name: Str,
        status: Schema.Literals(["UP", "HASISSUES", "UNDERMAINTENANCE"]),
    }),
    activeIncidents: Entries,
});
const InstatusIncident = Schema.Struct({ name: Str, impact: MaybeStr });
const InstatusComponents = Schema.Struct({ components: Schema.Array(Schema.Unknown) });
const InstatusComponent = Schema.Struct({
    id: Str,
    name: Str,
    status: Str,
    group: Schema.optional(Schema.NullOr(Schema.Struct({ id: Str, name: Str }))),
});

const WakebirdInstance = Schema.Struct({ domainSlug: Schema.NullOr(Str) });
const WakebirdPage = Schema.Struct({
    title: Str,
    locked: Schema.Boolean,
    overall: Str,
    groups: Schema.Array(Schema.Unknown),
    posts: Entries,
});
const WakebirdGroup = Schema.Struct({ name: Str, monitors: Schema.Array(Schema.Unknown) });
const WakebirdMonitor = Schema.Struct({ name: Str, state: Str });
const WakebirdPost = Schema.Struct({ title: Str, severity: Str, resolved: Schema.Boolean });

const words = (pairs: Record<string, Status>, other: Status) => {
    const known = new Map(Object.entries(pairs));
    return (word: string | null | undefined): Status => known.get(word ?? "") ?? other;
};

const statuspageStatus = words(
    {
        operational: "operational",
        under_maintenance: "maintenance",
        degraded_performance: "degraded",
        partial_outage: "partial",
        major_outage: "major",
    },
    "unknown",
);
/** Atlassian's own scale: "major" is headed "Partial System Outage", "critical" is "Major System Outage". */
const statuspageIndicator = words(
    {
        none: "operational",
        maintenance: "maintenance",
        minor: "degraded",
        major: "partial",
        critical: "major",
    },
    "unknown",
);
const instatusStatus = words(
    {
        OPERATIONAL: "operational",
        UNDERMAINTENANCE: "maintenance",
        DEGRADEDPERFORMANCE: "degraded",
        PARTIALOUTAGE: "partial",
        MAJOROUTAGE: "major",
    },
    "unknown",
);
const wakebirdStatus = words(
    {
        up: "operational",
        maintenance: "maintenance",
        down: "outage",
        pending: "none",
        paused: "none",
    },
    // Also "unchecked", and whatever a later version says: a word Wakebird does not know is not "up".
    "unknown",
);

/** "degraded" is what a Wakebird page says when some of its monitors are down. */
const wakebirdOverall = words(
    {
        operational: "operational",
        outage: "outage",
        degraded: "partial",
        maintenance: "maintenance",
    },
    "unknown",
);

const worst = (statuses: readonly Status[], from: Status): Status =>
    statuses.reduce((a, b) => (SEVERITY[b] > SEVERITY[a] ? b : a), from);

/** One of each id: of two with the same, the one in more trouble. */
function partsOf(parts: readonly Part[]): Part[] {
    const byId = new Map<string, Part>();
    // Thousands of components can share one group.
    const groups = new Map<string, string>();
    const groupName = (name: string) => {
        const known = groups.get(name) ?? plain(name);
        groups.set(name, known);
        return known;
    };
    for (const part of parts.slice(0, MAX_PARTS)) {
        const id = plain(part.id, 250);
        const same = byId.get(id);
        // Of two in no trouble, the one whose state is not known counts.
        const [a, b] = part.status === "unknown" ? [part, same] : [same, part];
        const status = worst(b ? [b.status] : [], (a ?? part).status);
        byId.set(id, {
            ...part,
            id,
            name: plain(part.name) || "Unnamed",
            group: groupName(part.group),
            status,
        });
    }
    return [...byId.values()];
}

/** Thrown when an answer is not of the kind it was read as. Anything else thrown means there was no answer. */
class NotThisKind extends Error {}

/** Thrown when asking again later would not help. */
class Lasting extends Error {}

/** Asks the page at `path` for JSON of a shape. */
type Ask = <S extends Schema.Codec<any, any>>(path: string, shape: S) => Promise<S["Type"]>;

type Read = (address: URL, ask: Ask) => Promise<Omit<Page, "kind">>;

const readStatuspage: Read = async (address, ask) => {
    const found = await ask("/api/v2/summary.json", Statuspage);
    const components = known(
        found.components,
        valid(StatuspageComponent, found.components, MAX_PARTS),
    );
    const groups = new Map(components.filter((c) => c.group).map((c) => [c.id, c.name]));
    const parentOf = new Map(components.map((c) => [c.id, c.group_id]));
    const parts = partsOf(
        components.map((c) => ({
            id: c.id,
            name: c.name,
            group: groups.get(c.group_id ?? "") ?? "",
            isGroup: c.group === true,
            status: statuspageStatus(c.status),
        })),
    );
    return {
        name: plain(found.page.name),
        url: address.href,
        overall: worst(
            parts.map((p) => p.status),
            statuspageIndicator(found.status.indicator),
        ),
        parts,
        notices: valid(StatuspageIncident, found.incidents, MAX_NOTICES).map((i) => ({
            title: plain(i.name),
            parts: valid(Affected, i.components, MAX_PARTS)
                .flatMap(({ id }) => [id, parentOf.get(id) ?? ""])
                .filter(Boolean),
        })),
    };
};

const readInstatus: Read = async (address, ask) => {
    const { page, activeIncidents } = await ask("/summary.json", InstatusSummary);
    const listed = await ask("/v2/components.json", InstatusComponents);
    const components = known(
        listed.components,
        valid(InstatusComponent, listed.components, MAX_PARTS),
    );
    const groups = new Set(components.flatMap((c) => c.group?.id ?? []));
    const parts = partsOf(
        components.map((c) => ({
            id: c.id,
            name: c.name,
            group: c.group?.name ?? "",
            isGroup: groups.has(c.id),
            status: instatusStatus(c.status),
        })),
    );
    const incidents = known(
        activeIncidents ?? [],
        valid(InstatusIncident, activeIncidents, MAX_NOTICES),
    );
    return {
        name: plain(page.name),
        url: address.href,
        // "HASISSUES" does not say how bad it is. The incidents and the components do.
        overall:
            page.status === "UP"
                ? "operational"
                : page.status === "UNDERMAINTENANCE"
                  ? "maintenance"
                  : worst(
                        [
                            ...incidents.map((i) => instatusStatus(i.impact)),
                            ...parts.map((p) => p.status),
                        ],
                        "degraded",
                    ),
        parts,
        notices: incidents.map((i) => ({ title: plain(i.name), parts: [] })),
    };
};

const readWakebird: Read = async (address, ask) => {
    const named = wakebirdSlug(address);
    const slug =
        named ??
        (
            await ask(
                `/api/uptime/instance?host=${encodeURIComponent(address.host)}`,
                WakebirdInstance,
            )
        ).domainSlug;
    if (!slug) throw new NotThisKind();
    const found = await ask(
        `/api/uptime/public-status?slug=${encodeURIComponent(slug)}`,
        WakebirdPage,
    );
    if (found.locked) throw new Lasting("the page asks for a password");
    const groups = known(found.groups, valid(WakebirdGroup, found.groups, MAX_PARTS));
    const listed = groups.flatMap((g) => g.monitors);
    const parts = partsOf(
        known(
            listed,
            groups.flatMap((g) =>
                valid(WakebirdMonitor, g.monitors, MAX_PARTS).map((m) => ({
                    // Its public answer has no ids, so a monitor goes by its group and name.
                    id: `${g.name}/${m.name}`,
                    name: m.name,
                    group: g.name,
                    isGroup: false,
                    status: wakebirdStatus(m.state),
                })),
            ),
        ),
    );
    return {
        name: plain(found.title),
        url: address.href,
        overall: worst(
            parts.map((p) => p.status),
            wakebirdOverall(found.overall),
        ),
        parts,
        notices: valid(WakebirdPost, found.posts, MAX_NOTICES)
            .filter((p) => !p.resolved && p.severity !== "info")
            .map((p) => ({ title: plain(p.title), parts: [] })),
    };
};

const READERS: Record<PageKind, Read> = {
    statuspage: readStatuspage,
    instatus: readInstatus,
    wakebird: readWakebird,
};

const wakebirdSlug = (address: URL) =>
    /^\/status\/([a-z0-9][a-z0-9-]{0,62})\/?$/.exec(address.pathname)?.[1];

/**
 * The address of the page that was typed: one address for a page, whichever part of it was copied. A bare host name
 * is read as https. Null when it is no web address.
 */
export function pageAddress(text: string): URL | null {
    const typed = text.trim();
    const whole = /^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`;
    if (typed === "" || !URL.canParse(whole)) return null;
    const url = new URL(whole);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    const slug = wakebirdSlug(url);
    return new URL(slug ? `/status/${slug}` : "/", url.origin);
}

const NOT_READABLE = "it is not of a kind Wakebird reads";

export const refusalOf = ({ error, lasting }: { error: string; lasting?: boolean }) =>
    [
        `Wakebird cannot read a status page there${error === NOT_READABLE ? "" : `: ${error}`}`,
        ...(lasting ? [] : ["It asks a page once a minute, so wait before you try again"]),
        `It reads pages made with ${READABLE_KINDS}`,
    ].join(". ");

const isLasting = (cause: unknown): boolean =>
    cause instanceof TargetRefused ||
    cause instanceof Lasting ||
    (cause as { code?: unknown } | null)?.code === "ENOTFOUND";

async function read(net: Net, address: URL, known: PageKind | undefined, signal: AbortSignal) {
    let refused: string | null = null;
    const ask: Ask = async (path, shape) => {
        const answer = await guardedRequest(net, address.origin + path, {
            readBody: true,
            maxBody: MAX_PAGE_BYTES,
            redirects: 5,
            headers: { accept: "application/json" },
            signal,
        });
        if (answer.status < 200 || answer.status > 299) {
            if (answer.status >= 500 || answer.status === 429)
                refused ??= `it answered with status ${answer.status}`;
            throw new NotThisKind();
        }
        if (Buffer.byteLength(answer.body) >= MAX_PAGE_BYTES)
            throw new Error(`its answer is over ${MAX_PAGE_BYTES / 1024 / 1024} MB`);
        let json: unknown;
        try {
            json = JSON.parse(answer.body);
        } catch {
            throw new NotThisKind();
        }
        return Option.getOrThrowWith(
            Schema.decodeUnknownOption(shape)(json),
            () => new NotThisKind(),
        );
    };
    const first = known ?? (wakebirdSlug(address) ? "wakebird" : "statuspage");
    const kinds = [first, ...(Object.keys(PAGE_KINDS) as PageKind[]).filter((k) => k !== first)];
    for (const kind of kinds)
        try {
            return { kind, ...(await READERS[kind](address, ask)) } satisfies Page;
        } catch (cause) {
            if (!(cause instanceof NotThisKind)) throw cause;
            // A page of a known kind that is in trouble is not asked for the other kinds as well.
            if (known && refused) break;
        }
    throw refused ? new Error(refused) : new Lasting(NOT_READABLE);
}

export interface LookOptions {
    /** Pages are shared between the monitors of one team, and nobody else. */
    readonly team: string;
    readonly url: string;
    readonly timeoutMs: number;
    readonly now?: number;
    /** How much more than a minute old the kept answer may be, for work that began with it. Under a minute. */
    readonly graceMs?: number;
}

/** Looks at pages, each at most once a minute for a team: in between, the last answer or failure is given again. */
export function createPageReader(net: Net) {
    type Asked = { at: number; look: Promise<Look> };
    const asked = new Map<string, Asked>();
    const kinds = new Map<string, { at: number; kind: PageKind }>();

    const ask = (key: string, address: URL, now: number): Asked => {
        // An answer can be large, so it is held no longer than it can be given again.
        for (const [old, { at }] of asked) if (now - at >= 2 * ASK_EVERY_MS) asked.delete(old);
        for (const [old, { at }] of kinds) if (now - at > FORGET_MS) kinds.delete(old);
        const started = performance.now();
        const entry: Asked = {
            at: now,
            look: read(net, address, kinds.get(key)?.kind, AbortSignal.timeout(ASK_EVERY_MS)).then(
                (page): Look => {
                    kinds.set(key, { at: now, kind: page.kind });
                    return { at: now, page, latencyMs: Math.round(performance.now() - started) };
                },
                (cause): Look => ({
                    at: now,
                    error: plain(errorMessage(cause), 120),
                    lasting: isLasting(cause),
                }),
            ),
        };
        asked.set(key, entry);
        return entry;
    };

    return async ({
        team,
        url,
        timeoutMs,
        now = Date.now(),
        graceMs = 0,
    }: LookOptions): Promise<Look> => {
        const address = pageAddress(url);
        if (!address) return { at: now, error: "that is not a web address", lasting: true };
        const key = `${team} ${address.href}`;
        const last = asked.get(key);
        const entry =
            last && Math.abs(now - last.at) < ASK_EVERY_MS + graceMs
                ? last
                : ask(key, address, now);
        // Each monitor waits as long as it is set to. The request itself goes on for the others.
        const late = Promise.withResolvers<Look>();
        const timer = setTimeout(() => {
            late.resolve({ at: entry.at, error: `timed out after ${timeoutMs / 1000}s` });
        }, timeoutMs);
        try {
            return await Promise.race([entry.look, late.promise]);
        } finally {
            clearTimeout(timer);
        }
    };
}

const listed = (names: readonly string[]) => {
    const shown = names.slice(0, 2);
    const more = names.length - shown.length;
    return more > 0 ? `${shown.join(", ")} and ${more} more` : shown.join(" and ");
};

export interface Followed {
    /** Empty follows the whole page. */
    readonly components: readonly { readonly id: string; readonly name: string }[];
    readonly degradedIsDown: boolean;
}

/** Whether a component in this state alone makes a monitor that follows it go down. */
export const isDown = (status: Status, degradedIsDown: boolean): boolean =>
    SEVERITY[status] >= SEVERITY[degradedIsDown ? "degraded" : "partial"];

/** Why the monitor is down, in the page's words, such as "Partial outage: API (Payments are delayed)", or null. */
export function verdict(page: Page, { components, degradedIsDown }: Followed): string | null {
    const whole = components.length === 0;
    const byId = new Map(page.parts.map((p) => [p.id, p]));
    const gone = components.filter((c) => !byId.has(c.id));
    const followed = whole
        ? page.parts.filter((p) => !p.isGroup)
        : components.flatMap((c) => byId.get(c.id) ?? []);
    const status = worst(
        followed.map((p) => p.status),
        whole ? page.overall : "operational",
    );
    if (!isDown(status, degradedIsDown)) {
        if (gone.length > 0)
            return `${UNREADABLE}: it no longer lists ${listed(gone.map((c) => cutText(c.name, 60)))}`;
        if (whole && followed.length === 0 && page.overall === "unknown")
            return `${UNREADABLE}: it gives a state Wakebird does not know`;
        // Of a whole page, one odd part among many says little. All of them say that nothing is known.
        const unknown = followed.filter((p) => p.status === "unknown");
        const silent =
            unknown.length === followed.length ||
            (page.overall === "unknown" &&
                followed.every((p) => p.status === "unknown" || p.status === "none"));
        const odd = whole && !silent ? [] : unknown;
        return odd.length > 0
            ? `${UNREADABLE}: it gives ${listed(odd.map((p) => cutText(p.name, 60)))} a state Wakebird does not know`
            : null;
    }
    const hit = followed.filter((p) => SEVERITY[p.status] === SEVERITY[status]);
    const ids = new Set(hit.map((p) => p.id));
    const notice =
        page.notices.find((n) => n.parts.some((id) => ids.has(id))) ??
        (whole ? page.notices.find((n) => n.parts.length === 0 || hit.length === 0) : undefined);
    const names = listed(hit.map((p) => cutText(p.name, 60)));
    const said = `${STATUS_LABEL[status]}${names ? `: ${names}` : ""}`;
    return notice?.title
        ? `${said} (${cutText(notice.title, MAX_REASON - said.length - 3)})`
        : said;
}

/**
 * The components a person or an agent asked for, by id or by name, as the page has them. A string is what is wrong.
 */
export function chosenParts(
    page: Page,
    wanted: readonly { readonly id: string }[],
): { id: string; name: string }[] | string {
    const chosen = new Map<string, { id: string; name: string }>();
    // Looked up, not searched for: a page can have thousands of parts, and a hundred can be wanted.
    const byId = new Map(page.parts.map((p) => [p.id, p]));
    const byName = new Map<string, Part[]>();
    for (const p of page.parts)
        for (const name of p.group === "" ? [p.name] : [p.name, `${p.group}/${p.name}`]) {
            const key = name.toLowerCase();
            const others = byName.get(key);
            if (others) others.push(p);
            else byName.set(key, [p]);
        }
    for (const { id } of wanted) {
        const exact = byId.get(id);
        const named = byName.get(plain(id, 250).toLowerCase()) ?? [];
        if (!exact && named.length !== 1)
            return named.length > 1
                ? `The status page has ${named.length} components named ${plain(id, 60)}. Name the group too, as in ${named[0]!.group || "Group"}/${named[0]!.name}, or give the id`
                : `The status page does not list ${plain(id, 60) || "a component without a name"}. It has ${listed(page.parts.map((p) => p.name)) || "no components"}`;
        const part = exact ?? named[0]!;
        chosen.set(part.id, { id: part.id, name: part.name });
    }
    return [...chosen.values()];
}
