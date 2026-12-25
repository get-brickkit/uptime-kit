import { describe, expect, it } from "bun:test";
import { Html } from "foldkit";
import { Option } from "effect";
import { Message, SESSION, emptyModel, update, type ModelType } from "../web/app";
import { AppRoute } from "../web/route";
import type { MonitorView, StatusPage } from "../web/schemas";
import { DEFAULT_LOOK } from "../web/shared/designs";
import { canSearch, enterKey, LIMIT, results, shortcut } from "../web/search";
import { SearchMessage, type SearchMessage as Sent } from "../web/search-model";
import { commandMenu } from "../web/view/search";

const monitor = (id: string, extra: Partial<MonitorView> = {}): MonitorView => ({
    id,
    name: id,
    type: "http",
    target: `https://${id}.test/`,
    host: "",
    port: 0,
    intervalSec: 60,
    timeoutMs: 10_000,
    acceptedStatus: "200-399",
    method: "GET",
    headerNames: [],
    body: "",
    ignoreTls: false,
    followRedirects: true,
    invert: false,
    maxResponseMs: 0,
    jsonPath: "",
    jsonOp: "==",
    jsonExpected: "",
    dnsType: "A",
    dnsServer: "",
    pushToken: "",
    badgeToken: "",
    retryIntervalSec: 0,
    resendMinutes: 0,
    description: "",
    tags: [],
    group: "",
    keyword: "",
    keywordMode: "include",
    certWarnDays: 14,
    matchers: "",
    alertExpiryHours: 24,
    components: [],
    degradedIsDown: false,
    alertLastCallAt: null,
    channelIds: [],
    locationIds: [],
    locationRule: "most",
    unchecked: false,
    undecided: false,
    paused: false,
    state: "up",
    failures: 0,
    retries: 1,
    maintenance: false,
    downSince: null,
    last: null,
    heartbeats: [],
    uptime24h: 100,
    uptime30d: 100,
    avgLatencyMs: 120,
    ...extra,
});

const statusPage = (title: string): StatusPage => ({
    id: "p1",
    slug: "s",
    title,
    description: "",
    groups: [],
    domain: null,
    domainToken: null,
    domainVerifiedAt: null,
    logoUrl: "",
    footer: "saved footer",
    customCss: "",
    theme: "auto",
    showCertExpiry: false,
    noindex: false,
    locked: false,
    emailUpdates: "off",
    ...DEFAULT_LOOK,
});

const signedIn = (extra: Partial<ModelType> = {}): ModelType => ({
    ...emptyModel(AppRoute.Home(), 0),
    session: SESSION.SignedIn,
    adminLoaded: true,
    monitorsLoaded: true,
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
/** Enter on "Pause a monitor" and the like, and the moment its list needs to settle. */
const pick = (model: ModelType) => run(enter(model).model, SearchMessage.Settled());

const nodes = (model: ModelType) => {
    const all: any[] = [];
    const walk = (n: any) => {
        if (!n) return;
        all.push(n);
        (n.children ?? []).forEach(walk);
    };
    walk(commandMenu(Html.inertHtml as never, model));
    return all;
};
const attr = (node: any, key: string) => node.data?.attrs?.[key] ?? node.data?.props?.[key];
const texts = (model: ModelType) =>
    nodes(model).flatMap((n) => (typeof n.text === "string" ? [n.text] : []));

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
        expect(commands(enter(typed("changelog")))).toEqual([["Navigate", { href: "/changelog" }]]);
        expect(found(typed("releases"))).toEqual(["Changelog"]);
        expect(found(typed("maintenance"))).toContain("Start maintenance");
    });

    it("shows an admin page only to someone who may open it", () => {
        const as = (role: string) => ({
            workspace: { userId: "u", org: { id: "o", name: "O" }, role, orgs: [], mail: true },
            instance: {
                edition: "self-hosted",
                signUpOpen: false,
                setupNeeded: false,
                appUrl: "",
                domainSlug: null,
                passwordSignIn: true,
                providers: [{ id: "oidc", name: "Acme ID" }],
            },
        });
        expect(found(typed("sign-in", as("member")))).toContain("Profile");
        expect(found(typed("sign-in"))).not.toContain("Profile");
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

    describe("when the monitors are refreshed while it is open", () => {
        const zetas = ["zeta one", "zeta two", "zeta three"].map((n) => monitor(n));
        const [one, two, three] = zetas as [MonitorView, MonitorView, MonitorView];
        const pausing = pick(typed("pause a", { monitors: zetas }));
        const refresh = (model: ModelType, monitors: MonitorView[], extra = {}) =>
            update({ ...model, ...extra }, Message.LoadedMonitors({ monitors }));
        const refreshed = (model: ModelType, monitors: MonitorView[]) =>
            refresh(model, monitors).model;
        const target = (model: ModelType) => commands(enter(model)).map(([, args]) => args);
        const option = (model: ModelType, name: string) =>
            nodes(model).find((n) => attr(n, "role") === "option" && texts_(n).includes(name));
        const texts_ = (n: any): string[] =>
            n ? [n.text, ...(n.children ?? []).flatMap(texts_)].filter(Boolean) : [];

        it("keeps every row in its place, so a click and Enter act on the row that was there", () => {
            const pointed = run(pausing, SearchMessage.Pointed({ id: "monitor:zeta two" }));
            // Three goes down, which puts it first in a new list. Another one is new.
            const after = refreshed(pointed, [
                { ...three, state: "down" },
                monitor("zeta new", { state: "down" }),
                one,
                two,
            ]);
            expect(found(after)).toEqual(["zeta one", "zeta two", "zeta three"]);
            expect(texts_(option(after, "zeta three"))).toContain("Down");
            expect(target(after)).toMatchObject([{ id: "zeta two" }]);
            const second = results(after).rows[1]!.id;
            const clicked = send(after, SearchMessage.Chose({ id: second }));
            expect(commands(clicked)).toMatchObject([["ActOnMonitor", { id: "zeta two" }]]);
            expect(names(refresh(pointed, zetas))).toEqual([]);

            const typedOn = run(after, SearchMessage.Typed({ query: "zeta" }));
            expect(found(typedOn)).toEqual(["zeta three", "zeta new", "zeta one", "zeta two"]);
        });

        it("keeps the chosen row where it was when many monitors go down at once", () => {
            const many = Array.from({ length: 14 }, (_, i) => monitor(`late ${i}`));
            const before = pick(typed("pause a", { monitors: [...zetas, ...many] }));
            const after = refreshed(before, [
                ...zetas,
                ...many.map((m) => ({ ...m, state: "down" })),
            ]);
            expect(found(after)).toEqual(found(before));
            expect(target(after)).toMatchObject([{ id: "zeta one" }]);
        });

        it("greys out a chosen monitor that is gone, and does nothing until one is chosen again", () => {
            const chosen = run(pausing, SearchMessage.Moved({ to: "down" }));
            for (const [left, says] of [
                [[one, { ...two, paused: true }, three], "Paused"],
                [[one, three], "Deleted"],
            ] as const) {
                const after = refreshed(chosen, [...left]);
                expect(found(after)).toEqual(["zeta one", "zeta two", "zeta three"]);
                expect(attr(option(after, "zeta two"), "aria-disabled")).toBe("true");
                expect(attr(option(after, "zeta two"), "aria-selected")).toBe("false");
                expect(texts_(option(after, "zeta two"))).toContain(says);
                expect(target(after)).toEqual([]);
                const click = send(after, SearchMessage.Chose({ id: "monitor:zeta two" }));
                expect(click.model).toEqual(after);
                // The click took the focus from the field, and the keys with it.
                expect(names(click)).toEqual(["FocusSearch"]);
                const input = nodes(after).find((n) => attr(n, "role") === "combobox");
                expect(attr(input, "aria-activedescendant")).toBeUndefined();

                const moved = (...to: ("up" | "down" | "first" | "last")[]) =>
                    target(run(after, ...to.map((t) => SearchMessage.Moved({ to: t }))));
                expect(moved("down")).toMatchObject([{ id: "zeta three" }]);
                expect(moved("up")).toMatchObject([{ id: "zeta one" }]);
                expect(moved("first", "down")).toMatchObject([{ id: "zeta three" }]);
                expect(moved("last", "up")).toMatchObject([{ id: "zeta one" }]);
            }
            const none = refreshed(chosen, []);
            expect(run(none, SearchMessage.Moved({ to: "down" }))).toEqual(none);
        });

        it("fills the list once when the monitors arrive, and chooses the first if none was", () => {
            const waiting = typed("zeta", { monitorsLoaded: false });
            expect(target(waiting)).toEqual([]);
            const arrived = refresh(waiting, zetas);
            expect(found(arrived.model)).toEqual(["zeta one", "zeta two", "zeta three"]);
            expect(target(arrived.model)).toEqual([{ href: "/monitors/zeta one" }]);
            expect(names(arrived)).toEqual(["ShowActiveResult"]);
            expect(found(refreshed(arrived.model, [three]))).toHaveLength(3);

            // A row that was already chosen stays chosen.
            const opened = open({ monitorsLoaded: false });
            const after = refreshed(opened, [monitor("api", { state: "down" })]);
            expect(found(after)[0]).toBe("api");
            expect(target(after)).toEqual([{ href: "/" }]);
        });

        it("fills in status pages that arrive late, and leaves the monitors as they were", () => {
            const waiting = typed("zeta", { adminLoaded: false, monitors: zetas });
            const { model } = update(
                { ...waiting, monitors: [three, one, two] },
                Message.LoadedAdmin({
                    channels: [],
                    pages: [statusPage("Zeta status")],
                    posts: [],
                    windows: [],
                    locations: [],
                }),
            );
            expect(found(model)).toEqual(["zeta one", "zeta two", "zeta three", "Zeta status"]);
        });
    });

    describe("a key or button pressed for longer or more often than meant", () => {
        const key = (extra: object = {}) => ({
            key: "Enter",
            ctrlKey: false,
            metaKey: false,
            altKey: false,
            shiftKey: false,
            repeat: false,
            isComposing: false,
            ...extra,
        });

        it("does not act from the next list while Enter is held", () => {
            expect(enterKey(key())).toEqual(SearchMessage.Chose({ id: null }));
            const held = enterKey(key({ repeat: true }));
            const model = pick(typed("pause a", { monitors: [monitor("api")] }));
            // A message keeps the key from the browser; this one changes nothing.
            expect(send(model, held!)).toEqual({ model });
            expect(enterKey(key({ isComposing: true }))).toBeNull();
            expect(enterKey(key({ key: "a" }))).toBeNull();
        });

        it("ignores the second half of a double press or double click on an action", () => {
            const first = enter(typed("pause a", { monitors: [monitor("api")] }));
            expect(names(first)).toContain("SettleList");
            for (const id of [null, "monitor:api"]) {
                const second = send(first.model, SearchMessage.Chose({ id }));
                expect(second.model).toEqual(first.model);
                expect(names(second)).toEqual(id === null ? [] : ["FocusSearch"]);
            }
            for (const ready of [
                SearchMessage.Settled(),
                SearchMessage.Typed({ query: "ap" }),
                SearchMessage.Moved({ to: "down" }),
            ])
                expect(names(enter(run(first.model, ready)))).toEqual(["ActOnMonitor"]);
        });
    });

    it("says that monitors are loading, or could not be loaded, and not that there are none", () => {
        const loading = typed("zeta", { monitorsLoaded: false });
        expect(texts(loading)).not.toContain("No results");
        // Seen, and announced.
        expect(texts(loading).filter((t) => t === "Loading your monitors…")).toHaveLength(2);
        expect(texts(open({ monitorsLoaded: false })).join()).toMatch(
            /results\. Loading your monitors…/,
        );
        const failed = typed("zeta", { monitorsLoaded: false, errors: { overview: "Offline" } });
        expect(texts(failed)).toContain("Could not load your monitors.");
        expect(texts(typed("zeta"))).toContain("No results");
    });

    it("finds a name with accents however they are typed or stored", () => {
        const monitors = ["İstanbul", "Überwachung", "Café Zürich", "Cafe\u0301 split"].map((n) =>
            monitor(n),
        );
        const search = (query: string) => found(typed(query, { monitors }));
        expect(search("istanbul")).toEqual(["İstanbul"]);
        expect(search("uber")).toEqual(["Überwachung"]);
        for (const query of ["cafe", "café", "cafe\u0301", "CAFÉ"])
            expect(search(query)).toEqual(["Café Zürich", "Cafe\u0301 split"]);
        expect(search("zurich")).toEqual(["Café Zürich"]);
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
        const picking = pick(typed("pause a", { monitors }));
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
                act: "check",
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

    it("offers no check on an Alertmanager monitor, and shows no made-up address for it", () => {
        const monitors = [monitor("am", { type: "alertmanager", target: "alertmanager" })];
        expect(found(typed("check", { monitors }))).not.toContain("Check a monitor now");
        expect(results(typed("am", { monitors })).rows[0]).toMatchObject({ detail: "" });
    });

    it("shows a check as running until it ends, and signs you out if the session is gone", () => {
        const picking = pick(typed("check a", { monitors: [monitor("api")] }));
        const running = enter(picking).model;
        expect(running.busy).toContain("check:api");
        const finished = (unauthorized: boolean) =>
            run(
                running,
                SearchMessage.Finished({
                    act: "check",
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

    it("a pause that ends leaves a check of the same monitor running", () => {
        const model = open({ monitors: [monitor("api")], busy: ["check:api"] });
        const ended = (act: "check" | "pause" | "resume") =>
            run(
                model,
                SearchMessage.Finished({
                    act,
                    monitorId: "api",
                    who: " ",
                    text: "Done",
                    failed: false,
                    unauthorized: false,
                }),
            ).busy;
        expect(ended("pause")).toEqual(["check:api"]);
        expect(ended("resume")).toEqual(["check:api"]);
        expect(ended("check")).toEqual([]);
    });

    it("says it too when another request found the session gone first", () => {
        const out = update(
            open({ monitors: [monitor("api")] }),
            Message.FailedRequest({ scope: "overview", error: "No", unauthorized: true }),
        ).model;
        const late = run(
            out,
            SearchMessage.Finished({
                act: "pause",
                monitorId: "api",
                who: "u1 o1",
                text: "Could not pause api.",
                failed: true,
                unauthorized: true,
            }),
        );
        expect(late.errors["form:signin"]).toContain("not saved");
        expect(late.search.said).toBeNull();
    });

    it("says on the sign-in page that a pause was not saved, and nothing of the kind for a check", () => {
        const ended = (act: "check" | "pause") =>
            run(
                open({ monitors: [monitor("api")] }),
                SearchMessage.Finished({
                    act,
                    monitorId: "api",
                    who: " ",
                    text: "Could not",
                    failed: true,
                    unauthorized: true,
                }),
            ).errors["form:signin"];
        expect(ended("pause")).toContain("not saved");
        expect(ended("check")).toBeUndefined();
    });

    it("clears the last check's error when it starts a new one, as the page's button does", () => {
        const picking = pick(typed("check a", { monitors: [monitor("api")] }));
        const running = enter({
            ...picking,
            errors: { "check:api": "Too many requests", "form:list": "Other" },
        }).model;
        expect(running.errors).toEqual({ "form:list": "Other" });
    });

    it("does not start a second check of a monitor that is being checked", () => {
        const picking = pick(typed("check a", { monitors: [monitor("api")] }));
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
            workspace: {
                userId,
                org: { id: orgId, name: "O" },
                role: "owner",
                orgs: [],
                mail: true,
            },
        });
        const answer = SearchMessage.Finished({
            act: "check",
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
        const all = nodes(model);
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
        const pressed = SearchMessage.PressedShortcut();
        expect(shortcut(key({ ctrlKey: true }), false, false)).toEqual(pressed);
        expect(shortcut(key({ metaKey: true }), true, true)).toEqual(pressed);
        expect(shortcut(key({ ctrlKey: true }), true, false)).toEqual(pressed);
        expect(shortcut(key({ ctrlKey: true }), true, true)).toBeNull();
        expect(shortcut(key(), false)).toBeNull();
        expect(shortcut(key({ ctrlKey: true, shiftKey: true }), false)).toBeNull();
    });

    it("keeps a held Ctrl+K from the browser without closing the menu again", () => {
        const held = shortcut(
            {
                key: "k",
                ctrlKey: true,
                metaKey: false,
                altKey: false,
                shiftKey: false,
                repeat: true,
                isComposing: false,
            },
            false,
        );
        // A message is what stops the browser's own Ctrl+K; this one changes nothing.
        expect(held).not.toBeNull();
        expect(run(open(), held!)).toEqual(open());
        expect(run(signedIn(), held!)).toEqual(signedIn());
    });
});

describe("reduced motion", () => {
    it("wins over every transition of a dialog or a menu", async () => {
        const css = await Bun.file(new URL("../web/style.css", import.meta.url)).text();
        // Of two rules as specific as each other, the later one wins.
        for (const selector of [
            "ui-dialog-content.dialog",
            "ui-dialog-backdrop",
            "ui-menu-content.menu",
        ]) {
            const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(
                ([, on, body]) =>
                    on!.split(",").some((part) => part.trim() === selector) &&
                    /transition:/.test(body!),
            );
            expect(rules.at(-1)![2]).toContain("transition: none");
        }
    });
});
