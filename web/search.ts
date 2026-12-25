import { asksOnDemand, MONITOR_KINDS } from "./shared/monitor-types";
import { Effect, Option, Schema, Stream } from "effect";
import { Command, Dom, type Update } from "foldkit";
import { api, describe, LoadAdmin, LoadDetail, LoadMonitors, Navigate } from "./commands";
import { DEPLOYS } from "./deploy";
import { DOCS } from "./docs";
import { statusOf, type Status } from "./domain";
import { GUIDES } from "./guides";
import { Message, SESSION, type Model } from "./model";
import type { MonitorView } from "./schemas";
import { emptySearch, SearchMessage, type Search } from "./search-model";
import { DEPLOY_PREFIX, SELF_HOST_SLUG } from "./view/guides";
import { settingsTabsFor, tabLabel } from "./view/shell";

type Mode = NonNullable<Search["mode"]>;
type Result = Update.Return<Model, Message>;

type Go =
    | { to: "page"; href: string }
    | { to: "form"; href: string; route: Model["route"]["_tag"]; kind: string }
    | { to: "pick"; mode: Mode }
    | { to: "act"; mode: Mode; id: string; name: string }
    | { to: "signOut" };

export type Row = {
    id: string;
    name: string;
    kind: string;
    detail?: string;
    status?: Status;
    /** Also searched, after every match in a name. */
    words: readonly string[];
    go: Go;
    /** Deleted, or no longer fit for the action, since the list was made. It keeps its place. */
    gone?: boolean;
};

/** The most rows the list draws. */
export const LIMIT = 50;

const CANDIDATES: Record<Mode, (m: MonitorView) => boolean> = {
    check: (m) => asksOnDemand(m.type),
    pause: (m) => !m.paused,
    resume: (m) => m.paused,
};

const monitorRow = (m: MonitorView, mode: Mode | null): Row => {
    const address =
        MONITOR_KINDS[m.type].address === "secret"
            ? ""
            : m.target || (m.port ? `${m.host}:${m.port}` : m.host || "");
    const tags = m.tags.map((t) => t.name);
    return {
        id: `monitor:${m.id}`,
        name: m.name,
        kind: "Monitor",
        detail: [address, m.group, ...tags].filter(Boolean).join(" · "),
        status: statusOf(m),
        words: [address, m.group, ...tags],
        go: mode
            ? { to: "act", mode, id: m.id, name: m.name }
            : { to: "page", href: `/monitors/${m.id}` },
        gone: mode !== null && !CANDIDATES[mode](m),
    };
};

const page = (name: string, href: string, kind = "Page", words: readonly string[] = []): Row => ({
    id: `page:${href}`,
    name,
    kind,
    words,
    go: { to: "page", href },
});

const action = (name: string, go: Go): Row => ({
    id: `action:${name}`,
    name,
    kind: "Action",
    words: [],
    go,
});

const isDown = (m: MonitorView) => m.state === "down" && !m.paused && !m.maintenance;

const mainPages = (model: Model): Row[] => [
    page("Monitors", "/"),
    page("Status pages", "/status-pages"),
    page("Maintenance", "/maintenance"),
    page("Notifications", "/notifications"),
    ...settingsTabsFor(model).map((t) =>
        page(tabLabel(t), `/settings/${t}`, "Settings", [
            "Settings",
            ...(t === "profile" && model.instance?.providers.length ? ["Sign-in methods"] : []),
        ]),
    ),
    page("Docs", "/docs"),
];

const actions = (model: Model): Row[] => [
    action("Add a monitor", { to: "form", href: "/", route: "Home", kind: "monitor" }),
    ...(
        [
            ["Check a monitor now", "check"],
            ["Pause a monitor", "pause"],
            ["Resume a monitor", "resume"],
        ] as const
    ).flatMap(([name, mode]) =>
        model.monitors.some(CANDIDATES[mode]) ? [action(name, { to: "pick", mode })] : [],
    ),
    action("Add a channel", {
        to: "form",
        href: "/notifications",
        route: "Notifications",
        kind: "channel",
    }),
    action("New status page", {
        to: "form",
        href: "/status-pages",
        route: "StatusPages",
        kind: "page",
    }),
    action("Start maintenance", {
        to: "form",
        href: "/maintenance",
        route: "Maintenance",
        kind: "window",
    }),
    action("Sign out", { to: "signOut" }),
];

const morePages = (): Row[] => [
    page("Import", "/import"),
    page("Switch to Wakebird", "/guides", "Docs", ["Guides"]),
    page("Changelog", "/changelog", "Docs", ["Releases"]),
    ...DOCS.map((d) => page(d.title, `/docs/${d.slug}`, "Docs")),
    page("Self-host Wakebird", `/guides/${SELF_HOST_SLUG}`, "Docs"),
    ...DEPLOYS.map((d) => page(d.title, `/guides/${DEPLOY_PREFIX}${d.slug}`, "Docs")),
    ...GUIDES.map((g) => page(`Switch from ${g.name}`, `/guides/${g.slug}`, "Docs")),
];

/** Lower case without accent marks, whether a name stores "é" as one character or as two. */
const fold = (text: string): string =>
    text
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase();

/** 0: the name starts with the text. 1: a word of it does. 2: it contains it. 3: another field does. */
const rank = (row: Row, query: string): number | null => {
    const name = fold(row.name);
    if (name.startsWith(query)) return 0;
    if (name.split(/[^\p{L}\p{M}\p{N}]+/u).some((word) => word.startsWith(query))) return 1;
    if (name.includes(query)) return 2;
    return row.words.some((word) => fold(word).includes(query)) ? 3 : null;
};

/** Every row that fits, in order, from what the list was made of. */
function ordered(model: Model): Row[] {
    const { mode } = model.search;
    const query = fold(model.search.query.trim());
    const picked = mode ? model.monitors.filter(CANDIDATES[mode]) : null;
    const toRow = (m: MonitorView) => monitorRow(m, mode);
    if (query === "") {
        if (picked)
            return [...picked].sort((a, b) => Number(isDown(b)) - Number(isDown(a))).map(toRow);
        return [
            ...model.monitors.filter(isDown).map(toRow),
            ...mainPages(model),
            ...actions(model),
        ];
    }
    const source = picked?.map(toRow) ?? [
        ...model.monitors.map(toRow),
        ...model.pages.map((p) => ({
            ...page(p.title, `/status-pages/${p.id}`, "Status page", [p.slug]),
            detail: `/status/${p.slug}`,
        })),
        ...mainPages(model),
        ...actions(model),
        ...morePages(),
    ];
    return source
        .flatMap((row) => {
            const at = rank(row, query);
            return at === null ? [] : [{ row, at }];
        })
        .sort((a, b) => a.at - b.at)
        .map(({ row }) => row);
}

export function results(model: Model): { rows: readonly Row[]; total: number } {
    const { from, mode, query } = model.search;
    const all = ordered({
        ...model,
        ...from,
        monitors: from.monitors ?? [],
        pages: from.pages ?? [],
    });
    // Without text, the monitors that are down come first: too many must not push out the pages.
    const extra = all.length - LIMIT;
    const pages = all.findIndex((row) => row.kind !== "Monitor");
    const rows =
        extra > 0 && mode === null && fold(query.trim()) === ""
            ? all.toSpliced(pages - extra, extra)
            : all.slice(0, LIMIT);

    const live = new Map(model.monitors.map((m) => [`monitor:${m.id}`, m]));
    return {
        rows: rows.map((row): Row => {
            if (row.kind !== "Monitor") return row;
            const m = live.get(row.id);
            return m
                ? monitorRow(m, mode)
                : { ...row, gone: true, status: { tone: "idle", label: "Deleted" } };
        }),
        total: all.length,
    };
}

/** -1 when no row is chosen, or the chosen one is gone. */
export const activeIndex = (rows: readonly Row[], active: string | null): number =>
    rows.findIndex((row) => row.id === active && !row.gone);

const loaded = (model: Model): Search["from"] => ({
    monitors: model.monitorsLoaded ? model.monitors : null,
    pages: model.adminLoaded ? model.pages : null,
    workspace: model.workspace,
    instance: model.instance,
});

const chooseFirst = (model: Model): Model => ({
    ...model,
    search: { ...model.search, active: results(model).rows[0]?.id ?? null },
});

/** Gives an open list what had not loaded when it was made, once. What it has stays as it is. */
export function fillList(model: Model): Result {
    const { open, from, active } = model.search;
    const now = loaded(model);
    const late = (Object.keys(from) as (keyof typeof from)[]).some(
        (key) => from[key] === null && now[key] !== null,
    );
    if (!open || !late) return { model };
    const filled: Model = {
        ...model,
        search: {
            ...model.search,
            from: {
                monitors: from.monitors ?? now.monitors,
                pages: from.pages ?? now.pages,
                workspace: from.workspace ?? now.workspace,
                instance: from.instance ?? now.instance,
            },
        },
    };
    return {
        model: active === null ? chooseFirst(filled) : filled,
        commands: [ShowActive()],
    };
}

/** The same start as ClickedCheck: busy, and without the last try's error. */
const checking = (model: Model, key: string): Model => {
    const { [key]: _last, ...errors } = model.errors;
    return { ...model, errors, busy: [...model.busy, key] };
};

const whoIs = (model: Model): string => `${model.user?.id ?? ""} ${model.workspace?.org.id ?? ""}`;

export const canSearch = (model: Model): boolean =>
    model.session === SESSION.SignedIn &&
    model.route._tag !== "Status" &&
    model.route._tag !== "OAuthConsent";

const done = Message.GotSearch({ message: SearchMessage.Completed() });

const Focus = Command.define("FocusSearch", {
    messages: [Message.GotSearch],
    execute: Dom.focus("#search-input").pipe(Effect.ignore, Effect.as(done)),
});

const ShowActive = Command.define("ShowActiveResult", {
    messages: [Message.GotSearch],
    execute: Dom.scrollIntoView('#search-list [aria-selected="true"]').pipe(
        Effect.ignore,
        Effect.as(done),
    ),
});

/** Longer than the gap of a double press or double click. */
const Settle = Command.define("SettleList", {
    messages: [Message.GotSearch],
    execute: Effect.sleep("400 millis").pipe(
        Effect.as(Message.GotSearch({ message: SearchMessage.Settled() })),
    ),
});

export const Act = Command.define("ActOnMonitor", {
    args: {
        act: Schema.Literals(["check", "pause", "resume"]),
        id: Schema.String,
        name: Schema.String,
        who: Schema.String,
    },
    messages: [Message.GotSearch],
    execute: ({ act, id, name, who }) => {
        const finished = (text: string, failed = false, unauthorized = false) =>
            Message.GotSearch({
                message: SearchMessage.Finished({
                    act,
                    monitorId: id,
                    who,
                    text,
                    failed,
                    unauthorized,
                }),
            });
        return Effect.tryPromise(async () => {
            if (act === "check") {
                const r = await api().uptime.check({ id });
                return r.ok
                    ? finished(`Checked ${name}: up, ${r.latencyMs} ms.`)
                    : finished(`Checked ${name}: it failed. ${r.error ?? ""}`.trim(), true);
            }
            await api().uptime.monitor.update({ id, data: { paused: act === "pause" } });
            return finished(`${act === "pause" ? "Paused" : "Resumed"} ${name}.`);
        }).pipe(
            Effect.catch((cause) => {
                const { error, unauthorized } = describe(cause);
                return Effect.succeed(
                    finished(`Could not ${act} ${name}. ${error}`, true, unauthorized),
                );
            }),
        );
    },
});

const WORKING: Record<Mode, string> = { check: "Checking", pause: "Pausing", resume: "Resuming" };

export function searchUpdate(
    model: Model,
    message: SearchMessage,
    update: (model: Model, message: Message) => Result,
): Result {
    const to = (search: Partial<Search>, from: Model = model): Model => ({
        ...from,
        search: { ...from.search, ...search },
    });
    /** A new list, for something the person did. A refresh must not come here. */
    const list = (search: Partial<Search>): Model =>
        chooseFirst(to({ settling: false, ...search, from: loaded(model) }));
    const close = () => to({ ...emptySearch, said: model.search.said });
    const open = (): Result => ({
        model: { ...list({ ...emptySearch, open: true }), navOpen: false },
        commands: [Focus(), ...(model.adminLoaded ? [] : [LoadAdmin()])],
    });

    return SearchMessage.match<Result>(message, {
        Opened: open,
        PressedShortcut: () => {
            if (model.search.open) return { model: close() };
            // Another dialog is modal: the menu would act on the page under it.
            const busy = model.creating ?? model.editing ?? model.confirm;
            return canSearch(model) && busy === null ? open() : { model };
        },
        Closed: () => ({ model: close() }),
        Typed: ({ query }) => ({
            model: list({ query }),
            commands: [ShowActive()],
        }),
        Moved: ({ to: where }) => {
            const { rows } = results(model);
            const fits = (row: Row) => !row.gone;
            // Its place even when it is gone, so the arrows go on from there.
            const at = rows.findIndex((row) => row.id === model.search.active);
            const first = rows.find(fits);
            const last = rows.findLast(fits);
            const next = {
                up: rows.slice(0, Math.max(at, 0)).findLast(fits) ?? last,
                down: rows.slice(at + 1).find(fits) ?? first,
                first,
                last,
            }[where];
            return next
                ? { model: to({ active: next.id, settling: false }), commands: [ShowActive()] }
                : { model };
        },
        Pointed: ({ id }) => ({ model: id === model.search.active ? model : to({ active: id }) }),
        Backed: () => ({ model: list({ mode: null }), commands: [ShowActive()] }),
        Chose: ({ id }) => {
            const { rows } = results(model);
            const row =
                id === null
                    ? rows[activeIndex(rows, model.search.active)]
                    : rows.find((r) => r.id === id && !r.gone);
            if (!model.search.open) return { model };
            // A click that does nothing still took the focus from the field.
            if (model.search.settling || !row)
                return { model, commands: id === null ? [] : [Focus()] };
            const { go } = row;
            switch (go.to) {
                case "page":
                    return { model: close(), commands: [Navigate({ href: go.href })] };
                case "form":
                    return model.route._tag === go.route
                        ? update(close(), Message.ClickedOpenCreate({ kind: go.kind }))
                        : {
                              model: to({ opening: go.kind }, close()),
                              commands: [Navigate({ href: go.href })],
                          };
                case "pick":
                    return {
                        model: list({ mode: go.mode, query: "", settling: true }),
                        commands: [Focus(), ShowActive(), Settle()],
                    };
                case "signOut":
                    return update(
                        close(),
                        Message.ClickedAskDelete({ kind: "signout", id: "", name: "" }),
                    );
                case "act": {
                    const said = (text: string) => to({ said: { text, failed: false } }, close());
                    const key = go.mode === "check" ? `check:${go.id}` : null;
                    // The page's own button is off while a check runs: the menu starts no second one.
                    if (key && model.busy.includes(key))
                        return { model: said(`${go.name} was already being checked.`) };
                    const next = said(`${WORKING[go.mode]} ${go.name}…`);
                    return {
                        model: key ? checking(next, key) : next,
                        commands: [
                            Act({ act: go.mode, id: go.id, name: go.name, who: whoIs(model) }),
                        ],
                    };
                }
            }
        },
        Settled: () => ({ model: to({ settling: false }) }),
        Finished: ({ act, monitorId, who, text, failed, unauthorized }) => {
            // A pause marks nothing busy, and a check of the same monitor may still run.
            const freed =
                act === "check"
                    ? { ...model, busy: model.busy.filter((k) => k !== `check:${monitorId}`) }
                    : model;
            // It may answer after a sign-out or a change of team: that reader must not see it. Another request can
            // have found the session gone first, and the sign-in page still has to say that this was not saved.
            const ended = unauthorized && model.session === SESSION.SignedOut;
            if (who !== whoIs(model) && !ended) return { model: freed };
            if (unauthorized)
                return update(
                    model,
                    Message.FailedRequest({
                        scope: "search",
                        error: text,
                        unauthorized,
                        change: act !== "check",
                    }),
                );
            return {
                model: to({ said: { text, failed } }, freed),
                commands: [
                    LoadMonitors(),
                    ...(model.route._tag === "Monitor" ? [LoadDetail({ id: model.route.id })] : []),
                ],
            };
        },
        Dismissed: () => ({ model: to({ said: null }) }),
        Completed: () => ({ model }),
    });
}

const APPLE = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
export const SHORTCUT = APPLE ? "⌘K" : "Ctrl K";

type Key = Pick<
    KeyboardEvent,
    "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "repeat" | "isComposing"
>;

/** Enter in the menu. A held key must not go on to choose from the next list. */
export const enterKey = (e: Key): SearchMessage | null =>
    e.key !== "Enter" || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.isComposing
        ? null
        : e.repeat
          ? SearchMessage.Completed()
          : SearchMessage.Chose({ id: null });

/**
 * What a key does if it is Ctrl+K or Cmd+K. A message also keeps the key from the browser, so a held
 * key sends one that changes nothing. On a Mac, Ctrl+K in a text field deletes to the end of the
 * line: it stays.
 */
export const shortcut = (e: Key, inTextField: boolean, apple = APPLE): SearchMessage | null =>
    e.key.toLowerCase() === "k" &&
    (e.ctrlKey || e.metaKey) &&
    !e.altKey &&
    !e.shiftKey &&
    !e.isComposing &&
    !(apple && inTextField && !e.metaKey)
        ? e.repeat
            ? SearchMessage.Completed()
            : SearchMessage.PressedShortcut()
        : null;

export const inTextField = ({ target }: Event): boolean =>
    target instanceof Element &&
    target.closest("textarea, input:not(#search-input), [contenteditable]") !== null;

export const shortcutStream = (): Stream.Stream<Message> =>
    Dom.streamFromEventFilterMapPreventDefault({
        target: () => document,
        type: "keydown",
        filterMapEvent: (event) => {
            const inMenu = event.target instanceof Element && event.target.id === "search-input";
            const message = event.defaultPrevented
                ? null
                : ((inMenu ? enterKey(event) : null) ?? shortcut(event, inTextField(event)));
            return message ? Option.some(Message.GotSearch({ message })) : Option.none();
        },
    });
