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
};

/** The most rows the list draws. */
export const LIMIT = 50;

const monitorRow = (m: MonitorView, go: Go): Row => {
    const address =
        m.type === "push" ? "" : m.target || (m.port ? `${m.host}:${m.port}` : m.host || "");
    const tags = m.tags.map((t) => t.name);
    return {
        id: `monitor:${m.id}`,
        name: m.name,
        kind: "Monitor",
        detail: [address, m.group, ...tags].filter(Boolean).join(" · "),
        status: statusOf(m),
        words: [address, m.group, ...tags],
        go,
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

const CANDIDATES: Record<Mode, (m: MonitorView) => boolean> = {
    check: (m) => m.type !== "push",
    pause: (m) => !m.paused,
    resume: (m) => m.paused,
};

const mainPages = (model: Model): Row[] => [
    page("Monitors", "/"),
    page("Status pages", "/status-pages"),
    page("Maintenance", "/maintenance"),
    page("Notifications", "/notifications"),
    ...settingsTabsFor(model).map((t) =>
        page(tabLabel(t), `/settings/${t}`, "Settings", ["Settings"]),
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
    ...DOCS.map((d) => page(d.title, `/docs/${d.slug}`, "Docs")),
    page("Self-host Wakebird", `/guides/${SELF_HOST_SLUG}`, "Docs"),
    ...DEPLOYS.map((d) => page(d.title, `/guides/${DEPLOY_PREFIX}${d.slug}`, "Docs")),
    ...GUIDES.map((g) => page(`Switch from ${g.name}`, `/guides/${g.slug}`, "Docs")),
];

/** 0: the name starts with the text. 1: a word of it does. 2: it contains it. 3: another field does. */
const rank = (row: Row, query: string): number | null => {
    const name = row.name.toLowerCase();
    if (name.startsWith(query)) return 0;
    if (name.split(/[^\p{L}\p{N}]+/u).some((word) => word.startsWith(query))) return 1;
    if (name.includes(query)) return 2;
    return row.words.some((word) => word.toLowerCase().includes(query)) ? 3 : null;
};

export function results(model: Model): { rows: readonly Row[]; total: number } {
    const { mode } = model.search;
    const query = model.search.query.trim().toLowerCase();
    const picked = mode
        ? model.monitors
              .filter(CANDIDATES[mode])
              .map((m) => monitorRow(m, { to: "act", mode, id: m.id, name: m.name }))
        : null;
    let all: Row[];
    if (query === "") {
        const toRow = (m: MonitorView) => monitorRow(m, { to: "page", href: `/monitors/${m.id}` });
        if (picked) {
            const down = new Set(model.monitors.filter(isDown).map((m) => `monitor:${m.id}`));
            all = picked.sort((a, b) => Number(down.has(b.id)) - Number(down.has(a.id)));
        } else {
            const rest = [...mainPages(model), ...actions(model)];
            const down = model.monitors.filter(isDown);
            all = [...down.slice(0, LIMIT - rest.length).map(toRow), ...rest];
            return {
                rows: all,
                total: all.length + Math.max(0, down.length - (LIMIT - rest.length)),
            };
        }
    } else {
        const source = picked ?? [
            ...model.monitors.map((m) => monitorRow(m, { to: "page", href: `/monitors/${m.id}` })),
            ...model.pages.map((p) => ({
                ...page(p.title, `/status-pages/${p.id}`, "Status page", [p.slug]),
                detail: `/status/${p.slug}`,
            })),
            ...mainPages(model),
            ...actions(model),
            ...morePages(),
        ];
        all = source
            .flatMap((row) => {
                const at = rank(row, query);
                return at === null ? [] : [{ row, at }];
            })
            .sort((a, b) => a.at - b.at)
            .map(({ row }) => row);
    }
    return { rows: all.slice(0, LIMIT), total: all.length };
}

export const activeIndex = (rows: readonly Row[], active: string | null): number =>
    Math.max(
        0,
        rows.findIndex((row) => row.id === active),
    );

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
                message: SearchMessage.Finished({ monitorId: id, who, text, failed, unauthorized }),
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
    const close = () => to({ open: false, query: "", active: null, mode: null });
    const open = (): Result => ({
        model: { ...to({ ...emptySearch, open: true }), navOpen: false },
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
            model: to({ query, active: null }),
            commands: [ShowActive()],
        }),
        Moved: ({ to: where }) => {
            const { rows } = results(model);
            if (rows.length === 0) return { model };
            const at = activeIndex(rows, model.search.active);
            const next = {
                up: (at - 1 + rows.length) % rows.length,
                down: (at + 1) % rows.length,
                first: 0,
                last: rows.length - 1,
            }[where];
            return { model: to({ active: rows[next]!.id }), commands: [ShowActive()] };
        },
        Pointed: ({ id }) => ({ model: id === model.search.active ? model : to({ active: id }) }),
        Backed: () => ({ model: to({ mode: null, active: null }), commands: [ShowActive()] }),
        Chose: ({ id }) => {
            const { rows } = results(model);
            const row =
                id === null
                    ? rows[activeIndex(rows, model.search.active)]
                    : rows.find((r) => r.id === id);
            if (!model.search.open || !row) return { model };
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
                        model: to({ mode: go.mode, query: "", active: null }),
                        commands: [Focus(), ShowActive()],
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
        Finished: ({ monitorId, who, text, failed, unauthorized }) => {
            const freed = { ...model, busy: model.busy.filter((k) => k !== `check:${monitorId}`) };
            // It may answer after a sign-out or a change of team: that reader must not see it.
            if (who !== whoIs(model)) return { model: freed };
            if (unauthorized)
                return update(
                    model,
                    Message.FailedRequest({ scope: "search", error: text, unauthorized }),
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

/** Ctrl+K or Cmd+K. On a Mac, Ctrl+K in a text field deletes to the end of the line: it stays. */
export const isShortcut = (
    e: Pick<
        KeyboardEvent,
        "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "repeat" | "isComposing"
    >,
    inTextField: boolean,
    apple = APPLE,
): boolean =>
    e.key.toLowerCase() === "k" &&
    (e.ctrlKey || e.metaKey) &&
    !e.altKey &&
    !e.shiftKey &&
    !e.repeat &&
    !e.isComposing &&
    !(apple && inTextField && !e.metaKey);

export const shortcutStream = (): Stream.Stream<Message> =>
    Dom.streamFromEventFilterMapPreventDefault({
        target: () => document,
        type: "keydown",
        filterMapEvent: (event) => {
            const field =
                event.target instanceof Element &&
                event.target.closest("textarea, input:not(#search-input), [contenteditable]") !==
                    null;
            return !event.defaultPrevented && isShortcut(event, field)
                ? Option.some(Message.GotSearch({ message: SearchMessage.PressedShortcut() }))
                : Option.none();
        },
    });
