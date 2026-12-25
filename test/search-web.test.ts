import { describe, expect, it } from "bun:test";
import { Html } from "foldkit";
import { Option } from "effect";
import { Message, SESSION, emptyModel, update, type ModelType } from "../web/app";
import { AppRoute } from "../web/route";
import type { MonitorView, StatusPage } from "../web/schemas";
import { canSearch, isShortcut, LIMIT, results } from "../web/search";
import { SearchMessage, type SearchMessage as Sent } from "../web/search-model";
import { commandMenu } from "../web/view/search";

const monitor = (name: string, extra: Partial<MonitorView> = {}) =>
    ({
        id: name,
        name,
        type: "http",
        target: `https://${name}.test/`,
        host: "",
        port: 0,
        tags: [],
        group: "",
        paused: false,
        maintenance: false,
        state: "up",
        failures: 0,
        retries: 1,
        last: null,
        heartbeats: [],
        channelIds: [],
        uptime24h: null,
        uptime30d: null,
        avgLatencyMs: null,
        downSince: null,
        ...extra,
    }) as unknown as MonitorView;

const signedIn = (extra: Partial<ModelType> = {}): ModelType => ({
    ...emptyModel(AppRoute.Home(), 0),
    session: SESSION.SignedIn,
    adminLoaded: true,
    ...extra,
});

const send = (model: ModelType, message: Sent) => update(model, Message.GotSearch({ message }));
const run = (model: ModelType, ...messages: Sent[]) =>
    messages.reduce((m, message) => send(m, message).model, model);
const open = (extra: Partial<ModelType> = {}) => run(signedIn(extra), SearchMessage.Opened());
const typed = (query: string, extra: Partial<ModelType> = {}) =>
    run(open(extra), SearchMessage.Typed({ query }));
const found = (model: ModelType) => results(model).rows.map((r) => r.name);
const commands = (r: { commands?: readonly { name: string; args?: unknown }[] }) =>
    (r.commands ?? []).map((c) => [c.name, c.args] as const);
const names = (r: { commands?: readonly { name: string }[] }) =>
    (r.commands ?? []).map((c) => c.name);
const enter = (model: ModelType) => send(model, SearchMessage.Chose({ id: null }));

const at = (pathname: string) => ({
    protocol: "http:",
    host: "localhost",
    port: Option.none(),
    pathname,
    search: Option.none(),
    hash: Option.none(),
});

describe("the Ctrl+K menu", () => {
    it("opens and closes with the shortcut, only for someone signed in and with no other dialog up", () => {
        const opened = run(signedIn(), SearchMessage.PressedShortcut());
        expect(opened.search.open).toBe(true);
        expect(run(opened, SearchMessage.PressedShortcut()).search.open).toBe(false);
        for (const blocked of [
            signedIn({ session: SESSION.SignedOut }),
            signedIn({ route: AppRoute.Status({ slug: "acme" }) }),
            signedIn({ creating: "monitor" }),
            signedIn({ editing: "api" }),
            signedIn({ confirm: { kind: "signout", id: "", name: "" } }),
        ])
            expect(run(blocked, SearchMessage.PressedShortcut()).search.open).toBe(false);
        expect(canSearch(signedIn({ session: SESSION.SignedOut }))).toBe(false);
    });

    it("loads status pages only when they are missing, and asks the server nothing as you type", () => {
        expect(names(send(signedIn(), SearchMessage.Opened()))).not.toContain("LoadAdmin");
        expect(names(send(signedIn({ adminLoaded: false }), SearchMessage.Opened()))).toContain(
            "LoadAdmin",
        );
        expect(names(send(open(), SearchMessage.Typed({ query: "a" })))).toEqual([
            "ShowActiveResult",
        ]);
    });

    it("shows the monitors that are down first, then the main pages and actions", () => {
        const model = open({
            monitors: [
                monitor("fine"),
                monitor("broken", { state: "down" }),
                monitor("quiet", { state: "down", paused: true }),
            ],
        });
        expect(found(model).slice(0, 3)).toEqual(["broken", "Monitors", "Status pages"]);
        expect(found(model)).not.toContain("fine");
        expect(found(model)).toContain("Add a monitor");
        expect(found(model)).toContain("Sign out");
    });

    it("orders by name start, then word start, then contains, then address, group and tag", () => {
        const model = typed("pay", {
            monitors: [
                monitor("web", { tags: [{ name: "payments", color: "red" }] }),
                monitor("repay"),
                monitor("the pay API"),
                monitor("Payroll"),
                monitor("db", { group: "Payments" }),
                monitor("mail", { target: "", host: "pay.internal", port: 25, type: "tcp" }),
            ],
        });
        expect(found(model)).toEqual(["Payroll", "the pay API", "repay", "web", "db", "mail"]);
    });

    it("finds status pages, settings tabs, docs and actions", () => {
        const pages = [{ id: "p1", title: "Acme status", slug: "acme" } as StatusPage];
        expect(found(typed("acme", { pages }))).toEqual(["Acme status"]);
        expect(found(typed("api key"))).toContain("API keys");
        expect(found(typed("settings"))).toContain("Profile");
        expect(found(typed("importing"))).toContain("Importing");
        expect(found(typed("maintenance"))).toContain("Start maintenance");
    });

    it("shows an admin page only to someone who may open it", () => {
        const as = (role: string) => ({
            workspace: { userId: "u", org: { id: "o", name: "O" }, role, orgs: [] },
            instance: {
                edition: "self-hosted",
                signUpOpen: false,
                appUrl: "",
                domainSlug: null,
            },
        });
        expect(found(typed("mail", as("member")))).not.toContain("Mail");
        expect(found(typed("mail", as("admin")))).toContain("Mail");
    });

    it("draws at most 50 rows of 500 monitors and says how many there are", () => {
        const monitors = Array.from({ length: 500 }, (_, i) => monitor(`m${i}`));
        const { rows, total } = results(typed("m", { monitors }));
        expect(rows).toHaveLength(LIMIT);
        expect(total).toBeGreaterThanOrEqual(500);
        const down = results(open({ monitors: monitors.map((m) => ({ ...m, state: "down" })) }));
        expect(down.rows).toHaveLength(LIMIT);
        expect(down.rows.map((r) => r.name)).toContain("Sign out");
    });

    it("moves with the arrows, Home and End, wraps, and Enter takes the chosen row", () => {
        const model = typed("srv", { monitors: [monitor("srv-a"), monitor("srv-b")] });
        const chosen = (...to: ("up" | "down" | "first" | "last")[]) =>
            commands(enter(run(model, ...to.map((t) => SearchMessage.Moved({ to: t })))))[0]![1];
        expect(chosen()).toEqual({ href: "/monitors/srv-a" });
        expect(chosen("down")).toEqual({ href: "/monitors/srv-b" });
        expect(chosen("up")).toEqual({ href: "/monitors/srv-b" });
        expect(chosen("down", "down")).toEqual({ href: "/monitors/srv-a" });
        expect(chosen("last", "first")).toEqual({ href: "/monitors/srv-a" });
        expect(enter(model).model.search.open).toBe(false);
    });

    it("does nothing on Enter when nothing matches", () => {
        const model = typed("zzzz");
        expect(found(model)).toEqual([]);
        expect(enter(model).model).toEqual(model);
        expect(run(model, SearchMessage.Moved({ to: "down" }))).toEqual(model);
    });

    it("opens a form on the page it belongs to, going there first when needed", () => {
        const here = enter(typed("add a monitor"));
        expect(here.model.creating).toBe("monitor");
        expect(here.commands ?? []).toEqual([]);

        const away = enter(typed("add a channel"));
        expect(away.model.creating).toBeNull();
        expect(commands(away)).toEqual([["Navigate", { href: "/notifications" }]]);
        const arrived = update(away.model, Message.ChangedUrl({ url: at("/notifications") }));
        expect(arrived.model.creating).toBe("channel");
        const later = update(arrived.model, Message.ChangedUrl({ url: at("/maintenance") }));
        expect(later.model.creating).toBeNull();
    });

    it("opens a form on another page without the error of an earlier try", () => {
        const away = enter(typed("add a channel", { errors: { "form:channel": "Name it" } }));
        const arrived = update(away.model, Message.ChangedUrl({ url: at("/notifications") }));
        expect(arrived.model.creating).toBe("channel");
        expect(arrived.model.errors["form:channel"]).toBeUndefined();
    });

    it("asks before it signs out", () => {
        const out = enter(typed("sign out"));
        expect(out.model.confirm).toMatchObject({ kind: "signout" });
        expect(out.commands ?? []).toEqual([]);
    });

    it("pauses the monitor you pick and says so", () => {
        const monitors = [monitor("live"), monitor("asleep", { paused: true })];
        const picking = enter(typed("pause a", { monitors })).model;
        expect(picking.search).toMatchObject({ open: true, mode: "pause", query: "" });
        expect(found(picking)).toEqual(["live"]);
        expect(run(picking, SearchMessage.Backed()).search.mode).toBeNull();

        const acting = enter(picking);
        expect(commands(acting)).toEqual([
            ["ActOnMonitor", { act: "pause", id: "live", name: "live", who: " " }],
        ]);
        expect(acting.model.search.said).toEqual({ text: "Pausing live…", failed: false });

        const done = send(
            acting.model,
            SearchMessage.Finished({
                monitorId: "live",
                who: " ",
                text: "Paused live.",
                failed: false,
                unauthorized: false,
            }),
        );
        expect(done.model.search.said).toEqual({ text: "Paused live.", failed: false });
        expect(names(done)).toContain("LoadMonitors");
    });

    it("does not offer resume when nothing is paused, or check on a push monitor alone", () => {
        const found_ = found(open({ monitors: [monitor("job", { type: "push" })] }));
        expect(found_).toContain("Pause a monitor");
        expect(found_).not.toContain("Resume a monitor");
        expect(found_).not.toContain("Check a monitor now");
    });

    it("shows a check as running until it ends, and signs you out if the session is gone", () => {
        const picking = enter(typed("check a", { monitors: [monitor("api")] })).model;
        const running = enter(picking).model;
        expect(running.busy).toContain("check:api");
        const finished = (unauthorized: boolean) =>
            run(
                running,
                SearchMessage.Finished({
                    monitorId: "api",
                    who: " ",
                    text: "Could not check api. Too many requests",
                    failed: true,
                    unauthorized,
                }),
            );
        expect(finished(false).busy).not.toContain("check:api");
        expect(finished(false).search.said?.failed).toBe(true);
        expect(finished(true).session).toBe(SESSION.SignedOut);
        expect(finished(true).search.said).toBeNull();
    });

    it("clears the last check's error when it starts a new one, as the page's button does", () => {
        const picking = enter(typed("check a", { monitors: [monitor("api")] })).model;
        const running = enter({
            ...picking,
            errors: { "check:api": "Too many requests", "form:list": "Other" },
        }).model;
        expect(running.errors).toEqual({ "form:list": "Other" });
    });

    it("does not start a second check of a monitor that is being checked", () => {
        const picking = enter(typed("check a", { monitors: [monitor("api")] })).model;
        const second = enter({ ...picking, busy: ["check:api"] });
        expect(second.commands ?? []).toEqual([]);
        expect(second.model.busy).toEqual(["check:api"]);
        // Nothing of the menu's will answer, so the line must not claim to be waiting.
        expect(second.model.search.said).toEqual({
            text: "api was already being checked.",
            failed: false,
        });
    });

    it("drops the answer of an action asked for by another sign-in or team", () => {
        const as = (userId: string, orgId: string) => ({
            user: { id: userId, email: "", name: "" },
            workspace: { userId, org: { id: orgId, name: "O" }, role: "owner", orgs: [] },
        });
        const answer = SearchMessage.Finished({
            monitorId: "api",
            who: "u1 o1",
            text: "Paused api.",
            failed: false,
            unauthorized: false,
        });
        for (const now of [
            signedIn({ session: SESSION.SignedOut }),
            signedIn(as("u2", "o1")),
            signedIn(as("u1", "o2")),
        ]) {
            const late = send(now, answer);
            expect(late.model).toEqual(now);
            expect(late.commands ?? []).toEqual([]);
        }
        expect(send(signedIn(as("u1", "o1")), answer).model.search.said?.text).toBe("Paused api.");
    });

    it("is a combobox over a listbox that names the chosen row and counts the results", () => {
        const model = run(
            typed("srv", { monitors: [monitor("srv-a"), monitor("srv-b")] }),
            SearchMessage.Moved({ to: "down" }),
        );
        const all: any[] = [];
        const walk = (n: any) => {
            if (!n) return;
            all.push(n);
            (n.children ?? []).forEach(walk);
        };
        walk(commandMenu(Html.inertHtml as never, model));
        const attr = (node: any, key: string) => node.data?.attrs?.[key] ?? node.data?.props?.[key];
        const input = all.find((n) => attr(n, "role") === "combobox");
        const chosen = all.find((n) => attr(n, "id") === attr(input, "aria-activedescendant"));
        expect(attr(chosen, "role")).toBe("option");
        expect(attr(chosen, "aria-selected")).toBe("true");
        expect(all.some((n) => n.text === "2 results")).toBe(true);
    });

    it("takes Ctrl+K and Cmd+K, but leaves a Mac text field its own Ctrl+K", () => {
        const key = (extra: object = {}) => ({
            key: "k",
            ctrlKey: false,
            metaKey: false,
            altKey: false,
            shiftKey: false,
            repeat: false,
            isComposing: false,
            ...extra,
        });
        expect(isShortcut(key({ ctrlKey: true }), false, false)).toBe(true);
        expect(isShortcut(key({ metaKey: true }), true, true)).toBe(true);
        expect(isShortcut(key({ ctrlKey: true }), true, false)).toBe(true);
        expect(isShortcut(key({ ctrlKey: true }), true, true)).toBe(false);
        expect(isShortcut(key(), false)).toBe(false);
        expect(isShortcut(key({ ctrlKey: true, shiftKey: true }), false)).toBe(false);
    });
});
