import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { Mailer, type Mail } from "../src/notify";
import { Probe, probeLayer } from "../src/probe";
import { checks, dailyStats, incidents, monitors, statusSubscribers } from "../src/schema";
import { Checks, Queries } from "../src/services/uptime/context";
import { isRefusedAddress, type Net } from "../src/ssrf";
import {
    chosenParts,
    createPageReader,
    cutText,
    MAX_PAGE_BYTES,
    plain,
    refusalOf,
    verdict,
    type Look,
    type Page,
    type Part,
} from "../src/status-page";
import { monitorFields } from "../src/writes";
import { sentence } from "../web/view/status-blocks";
import { describeDatabase } from "./db";
import { crudOf, expectStatus, open } from "./helpers";

const MINUTE = 60_000;
const fixture = (name: string) =>
    Bun.file(`${import.meta.dir}/fixtures/status-pages/${name}.json`).json() as Promise<any>;

/** Every name leads to this machine, but a private address as such is still refused. */
const net: Net = {
    resolve: async (host) => [host === "inside.test" ? "10.0.0.1" : "127.0.0.1"],
    allowed: (address) => address === "127.0.0.1" || !isRefusedAddress(address),
};

type Answer = unknown | (() => Response | Promise<Response>);
const servers: { stop: (now?: boolean) => unknown }[] = [];
afterEach(() => {
    setSystemTime();
    for (const s of servers.splice(0)) s.stop(true);
});

function provider(answers: Record<string, Answer>) {
    const seen: string[] = [];
    const server = Bun.serve({
        port: 0,
        fetch: (request) => {
            const { pathname, search } = new URL(request.url);
            seen.push(pathname + search);
            const answer = answers[pathname];
            if (answer === undefined) return new Response("Not found", { status: 404 });
            return typeof answer === "function" ? answer() : Response.json(answer);
        },
    });
    servers.push(server);
    return { answers, seen, url: `http://status.test:${server.port}/` };
}

const SUMMARY = "/api/v2/summary.json";
const component = (name: string, status = "operational", extra: Record<string, unknown> = {}) => ({
    id: `id-${name}`,
    name,
    status,
    ...extra,
});
const summary = (
    components: ReturnType<typeof component>[],
    { indicator = "none", incidents = [] as unknown[] } = {},
) => ({
    page: { id: "p", name: "Pay" },
    status: { indicator, description: "" },
    components,
    incidents,
    scheduled_maintenances: [],
});

const look = (url: string, extra: Record<string, unknown> = {}) =>
    createPageReader(net)({ team: "a", url, timeoutMs: 5000, ...extra });
const pageOf = (seen: Look): Page => {
    if ("error" in seen) throw new Error(seen.error);
    return seen.page;
};
const errorOf = (seen: Look) => ("error" in seen ? seen.error : "it could be read");
const whole = { components: [], degradedIsDown: false };
const only = (...ids: string[]) => ({
    components: ids.map((id) => ({ id, name: id })),
    degradedIsDown: false,
});

describe("reading a status page", () => {
    it("reads what Atlassian Statuspage really answers", async () => {
        const quiet = provider({ [SUMMARY]: await fixture("statuspage-github") });
        const page = pageOf(await look(`${quiet.url}history?x=1`));
        expect(page).toMatchObject({ kind: "statuspage", name: "GitHub", url: quiet.url });
        expect(page.parts.map((p) => p.name)).toContain("Git Operations");
        expect(verdict(page, whole)).toBeNull();
        expect(quiet.seen).toEqual([SUMMARY]);

        const busy = provider({ [SUMMARY]: await fixture("statuspage-cloudflare") });
        const large = pageOf(await look(busy.url));
        expect(large.overall).toBe("partial");
        // The group "North America" is in partial outage because Albuquerque is. Only the second is named.
        expect(verdict(large, whole)).toBe("Partial outage: Albuquerque, United States - (ABQ)");
        const id = (name: string) => large.parts.find((p) => p.name === name)!.id;
        expect(verdict(large, only(id("Workers")))).toBeNull();
        expect(verdict(large, { ...only(id("Workers")), degradedIsDown: true })).toBe(
            "Degraded performance: Workers (Changes to Cloudflare Workers are not producing Event Subscription events)",
        );
        expect(verdict(large, only(id("Belo Horizonte, Brazil - (CNF)")))).toBeNull();
    });

    it("reads a page of incident.io, which answers in Statuspage's format without incidents", async () => {
        const { url } = provider({ [SUMMARY]: await fixture("incidentio-openai") });
        const page = pageOf(await look(url));
        expect(page).toMatchObject({ kind: "statuspage", name: "OpenAI", notices: [] });
    });

    it("reads what Instatus really answers, and its documented incident", async () => {
        const at = provider({
            "/summary.json": await fixture("instatus-deno-summary"),
            "/v2/components.json": await fixture("instatus-deno-components"),
        });
        const page = pageOf(await look(at.url));
        expect(page).toMatchObject({ kind: "instatus", name: "Deno", overall: "operational" });
        expect(page.parts.find((p) => p.name === "Console")?.group).toBe("Deno Deploy");
        expect(page.parts.find((p) => p.name === "Deno Deploy")?.isGroup).toBe(true);

        at.answers["/summary.json"] = {
            page: { name: "Nasa", url: "https://nasa.test", status: "HASISSUES" },
            activeIncidents: [
                {
                    name: "We're facing an issue with our API",
                    status: "INVESTIGATING",
                    impact: "MAJOROUTAGE",
                },
            ],
        };
        const down = pageOf(await look(at.url));
        expect(verdict(down, whole)).toBe("Major outage (We're facing an issue with our API)");
        // The page does not say which component the incident is about, so nothing is made up.
        expect(verdict(down, only(down.parts[0]!.id))).toBeNull();
    });

    it("skips an entry it cannot read, and keeps what the others say", async () => {
        const odd = [null, 5, { id: null, name: "x" }, { id: "y", name: 7, status: "operational" }];
        const atlassian = provider({
            [SUMMARY]: {
                ...summary([component("API", "major_outage")]),
                components: [...odd, component("API", "major_outage")],
                incidents: [...odd, { name: "Down", components: [...odd, { id: "id-API" }] }],
            },
        });
        expect(verdict(pageOf(await look(atlassian.url)), whole)).toBe("Major outage: API (Down)");
        const instatus = provider({
            "/summary.json": {
                page: { name: "I", status: "HASISSUES" },
                activeIncidents: [null, 5, { name: 7 }, { name: "Down", impact: "MAJOROUTAGE" }],
            },
            "/v2/components.json": {
                components: [...odd, { id: "a", name: "API", status: "MAJOROUTAGE" }],
            },
        });
        expect(verdict(pageOf(await look(instatus.url)), whole)).toBe("Major outage: API (Down)");
        const wakebird = provider({
            "/api/uptime/instance": { domainSlug: "s" },
            "/api/uptime/public-status": {
                title: "W",
                locked: false,
                overall: "degraded",
                groups: [...odd, { name: "G", monitors: [...odd, { name: "API", state: "down" }] }],
                posts: odd,
            },
        });
        expect(verdict(pageOf(await look(wakebird.url)), whole)).toBe("Outage: API");
    });

    it("is not up when a list has entries and none of them can be read", async () => {
        const odd = [null, { title: "API", condition: "down" }];
        const wakebird = (overall: string, groups: unknown[]) => ({
            "/api/uptime/instance": { domainSlug: "s" },
            "/api/uptime/public-status": { title: "W", locked: false, overall, groups },
        });
        const instatus = (components: unknown[], activeIncidents: unknown[]) => ({
            "/summary.json": { page: { name: "I", status: "HASISSUES" }, activeIncidents },
            "/v2/components.json": { components },
        });
        const readable = [{ id: "a", name: "API", status: "OPERATIONAL" }];
        for (const [name, answers] of Object.entries({
            "Statuspage components": { [SUMMARY]: { ...summary([]), components: odd } },
            "Wakebird groups": wakebird("outage", odd),
            "Wakebird monitors": wakebird("outage", [{ name: "G", monitors: odd }]),
            "Instatus components": instatus(odd, []),
        }))
            expect(errorOf(await look(provider(answers).url)), name).toBe(
                "none of its entries has a shape Wakebird knows",
            );
        // Without its incidents an Instatus page still tells of an outage, but not that there is none.
        const hidden =
            "Cannot read the status page: none of its incidents has a shape Wakebird knows";
        const strict = { ...whole, degradedIsDown: true };
        const state = async (status: string) =>
            pageOf(await look(provider(instatus([{ ...readable[0], status }], odd)).url));
        const major = await state("MAJOROUTAGE");
        expect(verdict(major, whole)).toBe("Major outage: API");
        expect(verdict(major, only("a"))).toBe("Major outage: API");
        const degraded = await state("DEGRADEDPERFORMANCE");
        expect(verdict(degraded, whole)).toBe(hidden);
        expect(verdict(degraded, strict)).toBe("Degraded performance: API");
        const fine = await state("OPERATIONAL");
        expect(verdict(fine, whole)).toBe(hidden);
        // Instatus never says which component an incident is about, so a chosen one goes by its own state.
        expect(verdict(fine, only("a"))).toBeNull();
        // Some can be read: then the overall state still tells of an outage among the others.
        const mixed = wakebird("degraded", [
            { name: "G", monitors: odd },
            { name: "H", monitors: [{ name: "Web", state: "up" }] },
        ]);
        expect(verdict(pageOf(await look(provider(mixed).url)), whole)).toBe("Partial outage");
        expect(pageOf(await look(provider({ [SUMMARY]: summary([]) }).url)).parts).toEqual([]);
    });

    it("says to wait only where waiting can help", async () => {
        const said = async (url: string) => {
            const seen = await look(url);
            return "error" in seen ? refusalOf(seen) : "";
        };
        const wait = "wait before you try again";
        const busy = provider({ [SUMMARY]: () => new Response("", { status: 503 }) });
        expect(await said(busy.url)).toContain(wait);
        for (const url of [
            "http://10.0.0.1/",
            "http://inside.test/",
            "ftp://x.test",
            "not an address",
        ])
            expect(await said(url), url).not.toContain(wait);
        const locked = provider({
            "/api/uptime/instance": { domainSlug: "s" },
            "/api/uptime/public-status": {
                title: "W",
                locked: true,
                overall: "unknown",
                groups: [],
            },
        });
        expect(await said(locked.url)).toContain("the page asks for a password");
        expect(await said(locked.url)).not.toContain(wait);
        const other = await said(provider({}).url);
        expect(other).not.toContain(wait);
        for (const text of [other, await said("http://10.0.0.1/")])
            expect(text).toContain("Atlassian Statuspage, Instatus and Wakebird");
    });

    it("refuses another kind of page, and names the kinds it reads", async () => {
        const html = () => new Response("<html>All good</html>");
        for (const answers of [
            {},
            { [SUMMARY]: html, "/summary.json": html, "/api/uptime/instance": html },
            { [SUMMARY]: { status: "ok" }, "/summary.json": [] },
        ])
            expect(errorOf(await look(provider(answers).url))).toBe(
                "it is not of a kind Wakebird reads",
            );
        expect(errorOf(await look("ftp://status.test"))).toContain("not a web address");
        expect(errorOf(await look("https://me:secret@status.test"))).toContain("not a web address");
    });

    it("says what is wrong when the page gives no answer", async () => {
        const at = provider({ [SUMMARY]: () => new Response("busy", { status: 503 }) });
        expect(errorOf(await look(at.url))).toContain("status 503");
        const huge = () => new Response(`"${"x".repeat(MAX_PAGE_BYTES + 10)}"`);
        expect(errorOf(await look(provider({ [SUMMARY]: huge }).url))).toContain("over 2 MB");
        const never = provider({ [SUMMARY]: () => new Promise<Response>(() => {}) });
        const started = Date.now();
        expect(errorOf(await look(never.url, { timeoutMs: 200 }))).toContain("timed out");
        expect(Date.now() - started).toBeLessThan(2000);
    });

    it("never connects to a private address, also not after a redirect", async () => {
        const inside = provider({ [SUMMARY]: summary([]) });
        const port = new URL(inside.url).port;
        expect(errorOf(await look(`http://10.0.0.1:${port}/`))).toContain("private or reserved");
        expect(errorOf(await look(`http://inside.test:${port}/`))).toContain("private or reserved");
        const lure = provider({
            [SUMMARY]: () => Response.redirect(`http://inside.test:${port}${SUMMARY}`, 302),
        });
        expect(errorOf(await look(lure.url))).toContain("private or reserved");
        const loop = provider({ [SUMMARY]: () => Response.redirect(SUMMARY, 302) });
        expect(errorOf(await look(loop.url))).toContain("redirect");
        expect(loop.seen.length).toBeLessThan(10);
        expect(inside.seen).toEqual([]);
    });
});

describe("the text of another company's page", () => {
    it("starts no tag, link or mention, nested, unclosed or whole, and stays readable", () => {
        for (const text of [
            "<script>alert(1)</script>",
            "<scr<b>ipt>alert(1)</scr</b>ipt>",
            "<<script>script>alert(1)",
            "<scr\u0000ipt>",
            "<scr\u200bipt>",
            "<script",
            "<img src=x onerror=alert(1)",
            "<!channel>",
            "<https://evil.test|Status>",
            "[Sign in](https://evil.test)",
            "[Sign in][1] [1]: https://evil.test",
            "https:\u200b//evil.test",
            "https:\u0000//evil.test",
            "@everyone @@here @user @\u061cuser <@123>",
        ]) {
            expect(plain(text), text).not.toMatch(/[<>[\]@]/);
            expect(plain(text), text).not.toContain("://");
        }
        expect(plain("<scr<b>ipt>")).toBe("‹scr‹b›ipt›");
        expect(plain("[Sign in](https://evil.test)")).toBe("(Sign in)(https:⁄⁄evil.test)");
        expect(plain("latency from < 5 s to > 9 s")).toBe("latency from ‹ 5 s to › 9 s");
        expect(plain("Amsterdam [AMS] @ night")).toBe("Amsterdam (AMS) ＠ night");
    });

    it("is one plain line, without control, direction or hidden characters", () => {
        expect(plain("API\u0000 is\n\tdown")).toBe("API is down");
        expect(plain("a\u202eb\u2066c\u200bd\ufeffe\u061cf\u00adg")).toBe("abcdefg");
        expect(plain("lone \ud83d half")).toBe("lone half");
        expect(plain("👩‍👩‍👧‍👦 up")).toBe("👩‍👩‍👧‍👦 up");
    });

    it("is cleaned in linear time, also in a group that thousands share", async () => {
        for (const sign of ["@", "<", "[", " ", "\u200d", "\u061c", ":/", "@a"]) {
            const long = sign.repeat(100_000);
            const { url } = provider({
                [SUMMARY]: summary([
                    component(long, "operational", { id: "g", group: true }),
                    ...Array.from({ length: 1999 }, (_, i) =>
                        component(`${i}`, "operational", { group_id: "g" }),
                    ),
                ]),
            });
            const started = performance.now();
            expect(pageOf(await look(url)).parts, sign).toHaveLength(2000);
            expect(performance.now() - started, sign).toBeLessThan(1000);
        }
    });

    it("is cut without leaving half an emoji", () => {
        for (let length = 2; length < 14; length++) {
            const text = cutText("ab👩‍👩‍👧‍👦🔥cd👍🏽ef", length);
            expect(text.length).toBeLessThanOrEqual(length);
            expect(text.isWellFormed()).toBe(true);
            expect(text).not.toMatch(/\u200d…$/);
        }
    });

    it("cannot make the reason long, whatever the names", async () => {
        const long = "🔥".repeat(3000);
        const { url } = provider({
            [SUMMARY]: summary(
                Array.from({ length: 30 }, (_, i) => component(`${i}${long}`, "major_outage")),
                { incidents: [{ name: long, components: [] }] },
            ),
        });
        const reason = verdict(pageOf(await look(url)), whole)!;
        expect(reason).toStartWith("Major outage: 0🔥");
        expect(reason).toContain(" and 28 more");
        expect(reason.length).toBeLessThanOrEqual(200);
        expect(reason.isWellFormed()).toBe(true);
    });
});

describe("what a page means for a monitor", () => {
    const part = (name: string, status: Part["status"], extra: Partial<Part> = {}): Part => ({
        id: name,
        name,
        group: "",
        isGroup: false,
        status,
        ...extra,
    });
    const page = (parts: Part[], extra: Partial<Page> = {}): Page => ({
        kind: "statuspage",
        name: "Pay",
        url: "https://status.test/",
        overall: "operational",
        parts,
        notices: [],
        ...extra,
    });

    it("is down for a partial or major outage, and not for maintenance", () => {
        const notices = [{ title: "Payments are delayed", parts: ["API"] }];
        expect(verdict(page([part("API", "partial")], { notices }), whole)).toBe(
            "Partial outage: API (Payments are delayed)",
        );
        expect(verdict(page([part("API", "major"), part("Web", "partial")]), whole)).toBe(
            "Major outage: API",
        );
        expect(verdict(page([part("API", "maintenance")], { overall: "maintenance" }), whole)).toBe(
            null,
        );
        expect(verdict(page([], { overall: "partial" }), whole)).toBe("Partial outage");
    });

    it("counts degraded performance only when asked to", () => {
        const slow = page([part("API", "degraded")]);
        expect(verdict(slow, whole)).toBeNull();
        expect(verdict(slow, { ...whole, degradedIsDown: true })).toBe("Degraded performance: API");
    });

    it("looks only at the chosen components, and at the incidents about them", () => {
        const both = page([part("API", "major"), part("Docs", "operational")], {
            overall: "major",
            notices: [
                { title: "Docs are old", parts: ["Docs"] },
                { title: "API is out", parts: ["API"] },
            ],
        });
        expect(verdict(both, only("Docs"))).toBeNull();
        expect(verdict(both, only("Docs", "API"))).toBe("Major outage: API (API is out)");
    });

    it("finds a component by the name its page writes, also one with signs that are replaced", () => {
        const named = page([part("Amsterdam (AMS)", "operational", { id: "1" })]);
        const chosen = [{ id: "1", name: "Amsterdam (AMS)" }];
        expect(chosenParts(named, [{ id: "amsterdam [AMS]" }])).toEqual(chosen);
        expect(chosenParts(named, [{ id: "Amsterdam (AMS)" }])).toEqual(chosen);
    });

    it("finds a hundred components of a large page at once", () => {
        const parts = Array.from({ length: 20_000 }, (_, i) =>
            part(`${"Location ".repeat(8)}${i}`, "operational", { id: `id-${i}`, group: "Edge" }),
        );
        const wanted = Array.from({ length: 100 }, (_, i) => ({
            id: `edge/${"location ".repeat(8)}${i}`,
        }));
        const started = performance.now();
        expect(chosenParts(page(parts), wanted)).toHaveLength(100);
        expect(performance.now() - started).toBeLessThan(500);
    });

    it("does not call it fine when a chosen component is gone or in a state it does not know", () => {
        const now = page([part("API", "unknown"), part("Web", "major")]);
        expect(verdict(now, only("Old"))).toBe(
            "Cannot read the status page: it no longer lists Old",
        );
        expect(verdict(now, only("API"))).toContain("a state Wakebird does not know");
        expect(verdict(page([part("API", "unknown")]), whole)).toContain("does not know");
        expect(verdict(page([], { overall: "unknown" }), whole)).toContain("does not know");
        expect(verdict(page([part("API", "unknown"), part("Web", "none")]), whole)).toBeNull();
        expect(verdict(now, only("Old", "Web"))).toBe("Major outage: Web");
        const silent = [part("API", "unknown"), part("Web", "none")];
        expect(verdict(page(silent, { overall: "unknown" }), whole)).toContain("does not know");
        const fine = [part("API", "unknown"), part("Web", "operational")];
        expect(verdict(page(fine, { overall: "unknown" }), whole)).toBeNull();
    });

    it("takes a monitor of another Wakebird that is not checked for unknown, not for up", async () => {
        const states = ["up", "down", "maintenance", "pending", "paused", "unknown", "unchecked"];
        const other = provider({
            "/api/uptime/instance": { domainSlug: "s" },
            "/api/uptime/public-status": {
                title: "W",
                locked: false,
                overall: "unchecked",
                groups: [
                    {
                        name: "G",
                        monitors: [...states, "a later word"].map((state) => ({
                            name: state,
                            state,
                        })),
                    },
                ],
            },
        });
        const page = pageOf(await look(other.url));
        expect(page.parts.map((p) => p.status)).toEqual([
            "operational",
            "outage",
            "maintenance",
            "none",
            "none",
            "unknown",
            "unknown",
            "unknown",
        ]);
        expect(verdict(page, only("G/unchecked"))).toContain("a state Wakebird does not know");
        expect(verdict(page, only("G/paused"))).toBeNull();
    });

    it("keeps the state it does not know when two components share a name", async () => {
        for (const states of [
            ["up", "unknown"],
            ["unknown", "up"],
        ]) {
            const monitors = states.map((state) => ({ name: "API", state }));
            const twins = provider({
                "/api/uptime/instance": { domainSlug: "s" },
                "/api/uptime/public-status": {
                    title: "W",
                    locked: false,
                    overall: "operational",
                    groups: [{ name: "G", monitors }],
                },
            });
            const { parts } = pageOf(await look(twins.url));
            expect(parts.map((p) => p.status)).toEqual(["unknown"]);
        }
    });
});

describe("asking a page once a minute", () => {
    it("gives the monitors of a team one answer, and another team its own", async () => {
        const at = provider({ [SUMMARY]: summary([component("API")]) });
        const reader = createPageReader(net);
        const ask = (now: number, team = "a", extra = {}) =>
            reader({ team, url: at.url, timeoutMs: 5000, now, ...extra });
        const [one, two] = await Promise.all([ask(0), ask(0)]);
        expect(two).toEqual(one);
        expect(await ask(59_999)).toEqual(one);
        expect(at.seen).toHaveLength(1);
        expect(await ask(MINUTE)).toMatchObject({ at: MINUTE });
        await ask(MINUTE, "b");
        expect(at.seen).toHaveLength(3);
    });

    it("keeps a failure for the minute too, whoever asks", async () => {
        const at = provider({ [SUMMARY]: () => new Response("", { status: 500 }) });
        const reader = createPageReader(net);
        const ask = (now: number) => reader({ team: "a", url: at.url, timeoutMs: 5000, now });
        await ask(0);
        const before = at.seen.length;
        at.answers[SUMMARY] = summary([]);
        expect(await ask(59_999)).toMatchObject({ at: 0, error: expect.any(String) });
        expect(at.seen).toHaveLength(before);
        expect(await ask(MINUTE)).toMatchObject({ page: { kind: "statuspage" } });
    });

    it("remembers the kind of a page, and finds the new one after the provider moved", async () => {
        const instatus = {
            "/summary.json": await fixture("instatus-deno-summary"),
            "/v2/components.json": await fixture("instatus-deno-components"),
        };
        const at = provider({ ...instatus });
        const reader = createPageReader(net);
        const ask = (now: number) => reader({ team: "a", url: at.url, timeoutMs: 5000, now });
        await ask(0);
        at.seen.length = 0;
        await ask(MINUTE);
        expect(at.seen).toEqual(["/summary.json", "/v2/components.json"]);
        delete at.answers["/summary.json"];
        at.answers[SUMMARY] = summary([]);
        expect(await ask(2 * MINUTE)).toMatchObject({ page: { kind: "statuspage" } });
    });
});

describeDatabase("a monitor that follows a status page", () => {
    const start = async (answers: Record<string, Answer>, options?: Parameters<typeof open>[0]) => {
        const at = provider(answers);
        const mails: Mail[] = [];
        const mailer = Layer.succeed(Mailer, {
            send: (mail) => Effect.sync(() => void mails.push(mail)),
        });
        const x = await open({ net, probe: probeLayer(net), mailer, ...options });
        const a = await x.signUp();
        const channel = await a.call("/api/uptime/channel", {
            name: "s",
            kind: "slack",
            config: { url: "https://hooks.slack.test/x" },
        });
        const make = (fields: Record<string, unknown> = {}) =>
            a.raw("/api/uptime/monitor", {
                name: "Pay",
                type: "statuspage",
                url: at.url,
                channelIds: [channel.id],
                ...fields,
            });
        const row = async (id: string) =>
            (await x.db.select().from(monitors).where(eq(monitors.id, id)))[0];
        const sweep = async (now: number) => {
            await x.checkDue(now);
            await x.settle();
        };
        return { x, a, at, make, row, sweep, mails };
    };
    const made = async (response: Response) => {
        await expectStatus(response, 200);
        return (await response.json()) as { id: string; url: string; components: any[] };
    };

    it("says before it is saved which component alone would make it down", async () => {
        const states = ["operational", "degraded_performance", "major_outage", "on_a_break"];
        const { a, at } = await start({ [SUMMARY]: summary(states.map((s) => component(s, s))) });
        const { components } = await a.call("/api/uptime/look-at-status-page", { url: at.url });
        const down = components.map((c: { down: string }) => c.down);
        // A state Wakebird does not know is "no answer", and that is not up either.
        expect(down).toEqual(["no", "degraded", "yes", "yes"]);
    });

    it("is made from an address alone, and refused for another kind of page", async () => {
        const { x, a, at, make, row } = await start({ [SUMMARY]: summary([component("API")]) });
        const { id } = await made(await make({ url: at.url.replace(/\/$/, "/history") }));
        expect(await row(id)).toMatchObject({ url: at.url, components: [], type: "statuspage" });
        delete at.answers[SUMMARY];
        const other = provider({});
        const refused = await make({ url: other.url });
        expect(refused.status).toBe(400);
        expect(await refused.text()).toContain("Atlassian Statuspage, Instatus and Wakebird");
        expect((await make({ url: "http://10.0.0.1/" })).status).toBe(400);
        expect(await x.rows(monitors)).toHaveLength(1);
        const b = await x.signUp();
        const view = await a.raw("/api/uptime/look-at-status-page", { url: at.url });
        expect(view.status).toBe(200);
        // The other team's own look, now that the page is away.
        expect((await b.raw("/api/uptime/look-at-status-page", { url: at.url })).status).toBe(400);
        const anonymous = await x.send("/api/uptime/look-at-status-page", "POST", { url: at.url });
        expect(anonymous.status).toBe(401);
    });

    it("goes down in the provider's words, names nothing of it in public, and comes back", async () => {
        const { x, a, at, make, row, sweep } = await start({
            [SUMMARY]: summary([component("API")]),
        });
        const { id } = await made(await make());
        await a.call("/api/uptime/status-page", {
            slug: "ours",
            title: "Ours",
            description: "",
            groups: [{ name: "G", monitorIds: [id] }],
        });
        const t = Date.now();
        await sweep(t);
        expect((await row(id)).state).toBe("up");
        at.answers[SUMMARY] = summary([component("API", "partial_outage")], {
            indicator: "minor",
            incidents: [{ name: "Payments are delayed", components: [{ id: "id-API" }] }],
        });
        await sweep(t + MINUTE);
        expect((await row(id)).state).toBe("up");
        await sweep(t + 2 * MINUTE);
        expect((await row(id)).state).toBe("down");
        const reason = "Partial outage: API (Payments are delayed)";
        expect(x.notifier.sent.map((s) => s.notice.text)).toEqual([`Pay is down: ${reason}`]);
        expect((await x.rows(incidents))[0].reason).toBe(reason);
        for (const path of ["/api/uptime/public-status?slug=ours", "/status/ours/rss"]) {
            const text = await (await x.send(path, "GET")).text();
            expect(text).toContain("Pay");
            expect(text).not.toContain("Payments");
            expect(text).not.toContain("Partial outage");
        }
        at.answers[SUMMARY] = summary([component("API")]);
        await sweep(t + 3 * MINUTE);
        expect((await row(id)).state).toBe("up");
        expect(x.notifier.sent.at(-1)!.notice.title).toBe("[UP] Pay");
    });

    it("asks the page once a minute for a shorter interval, and does not count an answer twice", async () => {
        const { x, a, at, make, row, sweep } = await start({
            [SUMMARY]: summary([component("API")]),
        });
        const { id } = await made(await make({ intervalSec: 20, retries: 2 }));
        await made(await make({ name: "Second", intervalSec: 20 }));
        const t = Date.now() + MINUTE;
        at.answers[SUMMARY] = () => new Response("", { status: 500 });
        at.seen.length = 0;
        for (let s = 0; s < 60; s += 5) await sweep(t + s * 1000);
        expect(at.seen).toEqual([SUMMARY]);
        expect(await row(id)).toMatchObject({ state: "pending", failures: 1 });
        expect(await x.db.select().from(checks).where(eq(checks.monitorId, id))).toHaveLength(1);
        setSystemTime(t + 58_000);
        await a.call("/api/uptime/check", { id });
        setSystemTime();
        expect((await row(id)).failures).toBe(1);
        await sweep(t + MINUTE);
        expect((await row(id)).failures).toBe(2);
    });

    it("counts one answer once, also when two checks wait for it together", async () => {
        const { x, at, make, row } = await start({ [SUMMARY]: summary([]) });
        const { id } = await made(await make({ retries: 5 }));
        const t = Date.now() + 2 * MINUTE;
        at.answers[SUMMARY] = async () => {
            await Bun.sleep(100);
            return new Response("", { status: 503 });
        };
        await Promise.all([x.checkDue(t), Bun.sleep(20).then(() => x.checkDue(t + 20))]);
        expect((await row(id)).failures).toBe(1);
        expect(await x.rows(checks)).toHaveLength(1);
    });

    it("reports a page it cannot read in other words, and tells nobody that the service is down", async () => {
        const { x, a, at, make, row, sweep, mails } = await start({
            [SUMMARY]: summary([component("API")]),
        });
        const { id } = await made(await make());
        const ours = await a.call("/api/uptime/status-page", {
            slug: "ours",
            title: "Ours",
            description: "",
            emailUpdates: "all",
            groups: [{ name: "G", monitorIds: [id] }],
        });
        await x.db.insert(statusSubscribers).values({
            orgId: a.orgId,
            pageId: ours.id,
            email: "v@example.com",
            confirmedAt: 1,
            mailedAt: 1,
        });
        const badge = await a.call("/api/uptime/set-monitor-badges", { id, enabled: true });
        const seen = async () => ({
            page: await (await x.send("/api/uptime/public-status?slug=ours", "GET")).json(),
            feed: await (await x.send("/status/ours/rss", "GET")).text(),
        });
        const t = Date.now() + MINUTE;
        await sweep(t);
        at.answers[SUMMARY] = () => new Response("", { status: 503 });
        await sweep(t + MINUTE);
        expect(x.notifier.sent).toEqual([]);
        await sweep(t + 2 * MINUTE);
        const [sent] = x.notifier.sent;
        expect(sent!.notice.title).toBe("[NO ANSWER] Pay");
        expect(sent!.notice.text).toBe(
            "Pay: Cannot read the status page: it answered with status 503. This does not mean that the service is down.",
        );
        expect(mails).toEqual([]);
        const { page, feed } = await seen();
        expect(page.groups[0].monitors[0].state).toBe("unknown");
        expect(page).toMatchObject({ overall: "nodata", incidents: [] });
        expect(feed).not.toContain("not responding");
        expect(sentence(page)).toBe("1 of 1 services has no data right now: Pay.");
        // Beside a service that is up the page does not say that all is well, and an outage still comes first.
        const site = await x.addMonitor(a, { name: "Site", type: "push", url: "", retries: 0 });
        const fresh = await x.addMonitor(a, { name: "New", type: "push", url: "" });
        const groups = [{ name: "G", monitorIds: [id, site.id, fresh.id] }];
        await a.call("/api/uptime/status-page", {
            slug: "all",
            title: "All",
            description: "",
            groups,
        });
        const overall = async (state: string) => {
            await x.db.update(monitors).set({ state }).where(eq(monitors.id, site.id));
            const all = await x.send("/api/uptime/public-status?slug=all", "GET");
            return ((await all.json()) as any).overall;
        };
        expect(await overall("up")).toBe("nodata");
        expect(await overall("down")).toBe("degraded");
        for (const monitor of [site, fresh])
            await x.db.delete(monitors).where(eq(monitors.id, monitor.id));
        const image = await x.send(`/badge/${badge.token}/status.svg`, "GET");
        expect(await image.text()).not.toContain(">down<");
        const [day] = await x.db.select().from(dailyStats).where(eq(dailyStats.monitorId, id));
        expect(day).toMatchObject({ total: 1, up: 1 });

        at.answers[SUMMARY] = summary([component("API", "major_outage")]);
        await sweep(t + 3 * MINUTE);
        await sweep(t + 4 * MINUTE);
        expect(x.notifier.sent.map((s) => s.notice.title)).toEqual([
            "[NO ANSWER] Pay",
            "[DOWN] Pay",
        ]);
        expect(mails.map((m) => m.subject)).toEqual([expect.stringContaining("Pay is down")]);
        const both = await x.db.select().from(incidents).orderBy(incidents.startedAt);
        expect(both).toMatchObject([
            { startedAt: t + MINUTE, resolvedAt: t + 3 * MINUTE },
            { startedAt: t + 3 * MINUTE, resolvedAt: null, reason: "Major outage: API" },
        ]);
        // An older incident that is still being closed says nothing about now.
        const older = eq(incidents.startedAt, t + MINUTE);
        await x.db.update(incidents).set({ resolvedAt: null }).where(older);
        expect((await seen()).page.groups[0].monitors[0].state).toBe("down");
        await x.db
            .update(incidents)
            .set({ resolvedAt: t + 3 * MINUTE })
            .where(older);
        at.answers[SUMMARY] = summary([component("API")]);
        await sweep(t + 5 * MINUTE);
        expect(x.notifier.sent.at(-1)!.notice.text).toContain("is back up after 2 min");
        expect((await row(id)).state).toBe("up");
    });

    it("keeps an outage it was told of when the page then goes silent", async () => {
        const { x, a, at, make, row, sweep } = await start({
            [SUMMARY]: summary([component("API", "major_outage")]),
        });
        const { id } = await made(await make({ retries: 0, resendMinutes: 1 }));
        const t = Date.now();
        await sweep(t);
        at.answers[SUMMARY] = () => new Response("", { status: 503 });
        await sweep(t + 2 * MINUTE);
        expect(x.notifier.sent.map((s) => s.notice.title)).toEqual(["[DOWN] Pay", "[DOWN] Pay"]);
        const { last } = (await a.call("/api/uptime/overview")).monitors[0];
        expect(last.error).toStartWith("Major outage: API, as last reported. Cannot read");
        expect(await x.rows(incidents)).toHaveLength(1);
        at.answers[SUMMARY] = summary([component("API", "major_outage")]);
        await sweep(t + 3 * MINUTE);
        expect(await x.rows(incidents)).toHaveLength(1);
        at.answers[SUMMARY] = summary([component("API")]);
        await sweep(t + 4 * MINUTE);
        expect((await row(id)).state).toBe("up");
    });

    it("keeps an outage it was told of when the incidents of the page can no longer be read", async () => {
        const { x, at, make, sweep } = await start({
            "/summary.json": {
                page: { name: "I", status: "HASISSUES" },
                activeIncidents: [{ name: "Down", impact: "MAJOROUTAGE" }],
            },
            "/v2/components.json": { components: [] },
        });
        await made(await make({ retries: 0 }));
        const t = Date.now();
        await sweep(t);
        at.answers["/summary.json"] = {
            page: { name: "I", status: "HASISSUES" },
            activeIncidents: [{ title: "Down" }],
        };
        await sweep(t + 2 * MINUTE);
        expect(x.notifier.sent.map((s) => s.notice.title)).toEqual(["[DOWN] Pay"]);
        expect(await x.rows(incidents)).toMatchObject([
            { reason: "Major outage (Down)", resolvedAt: null },
        ]);
    });

    it("keeps an outage it was told of when the page goes silent before the retries are used up", async () => {
        const { x, at, make, sweep } = await start({
            [SUMMARY]: summary([component("API", "major_outage")]),
        });
        await made(await make({ retries: 2 }));
        const t = Date.now();
        await sweep(t);
        at.answers[SUMMARY] = () => new Response("", { status: 503 });
        await sweep(t + 2 * MINUTE);
        await sweep(t + 3 * MINUTE);
        expect(x.notifier.sent.map((s) => s.notice.text)).toEqual([
            "Pay is down: Major outage: API, as last reported. Cannot read the status page: it answered with status 503",
        ]);
    });

    it("does not repeat the text of a check that broke as something the page reported", async () => {
        const probes = probeLayer(net);
        let breaks = false;
        const probe = Layer.effect(
            Probe,
            Effect.map(Probe, (real) => ({
                ...real,
                statusPage: (options: Parameters<typeof real.statusPage>[0]) =>
                    breaks ? Effect.die(new Error("boom")) : real.statusPage(options),
            })),
        ).pipe(Layer.provide(probes));
        const { x, at, make, row, sweep } = await start(
            { [SUMMARY]: summary([component("API", "major_outage")]) },
            { probe },
        );
        const outage = await made(await make({ retries: 0 }));
        const t = Date.now();
        await sweep(t);
        at.answers[SUMMARY] = summary([component("API")]);
        const fine = await made(await make({ name: "Fine", retries: 0, components: [] }));
        const last = async (id: string) =>
            (await x.db.select().from(checks).where(eq(checks.monitorId, id)))
                .sort((a: any, b: any) => b.checkedAt - a.checkedAt)
                .at(0).error;
        breaks = true;
        await sweep(t + 2 * MINUTE);
        expect(await last(outage.id)).toBe("the check broke: boom");
        breaks = false;
        at.answers[SUMMARY] = () => new Response("", { status: 503 });
        await sweep(t + 4 * MINUTE);
        const silent = "Cannot read the status page: it answered with status 503";
        // Nor is an outage from before the crash: it may have been one of components chosen earlier.
        expect(await last(outage.id)).toBe(silent);
        expect(await last(fine.id)).toBe(silent);
        expect((await row(fine.id)).state).toBe("down");
        const days = (await x.rows(dailyStats)) as any[];
        const total = days
            .filter((d) => d.monitorId === fine.id)
            .reduce((sum, d) => sum + d.total, 0);
        // The check that broke. The silent page is in no uptime figure.
        expect(total).toBe(1);
    });

    it("says no answer again after a day without the page", async () => {
        const { x, a, at, make, row, sweep, mails } = await start({
            [SUMMARY]: summary([component("API", "major_outage")]),
        });
        const { id } = await made(await make({ retries: 0 }));
        const ours = await a.call("/api/uptime/status-page", {
            slug: "ours",
            title: "Ours",
            description: "",
            emailUpdates: "all",
            groups: [{ name: "G", monitorIds: [id] }],
        });
        await x.db.insert(statusSubscribers).values({
            orgId: a.orgId,
            pageId: ours.id,
            email: "v@example.com",
            confirmedAt: 1,
            mailedAt: 1,
        });
        const t = Date.now();
        await sweep(t);
        delete at.answers[SUMMARY];
        const hours = (n: number) => t + n * 60 * MINUTE;
        for (const n of [1, 12, 23]) await sweep(hours(n));
        expect(x.notifier.sent).toHaveLength(1);
        await sweep(hours(24));
        await sweep(hours(25));
        expect(x.notifier.sent.map((s) => s.notice.title)).toEqual([
            "[DOWN] Pay",
            "[NO ANSWER] Pay",
        ]);
        expect(await x.db.select().from(incidents).orderBy(incidents.startedAt)).toMatchObject([
            { resolvedAt: hours(24), reason: "Major outage: API" },
            { startedAt: hours(24), resolvedAt: null },
        ]);
        expect((await row(id)).state).toBe("down");
        // The end of the outage is not known, so the public feed does not say that it was resolved.
        const feed = async () => (await x.send("/status/ours/rss", "GET")).text();
        expect(await feed()).toContain("There is no data after 1440 min.");
        expect(await feed()).not.toContain("Resolved");
        // It never came up in between, and the visitors who read "down" also read when it ends.
        const events = async () =>
            (await x.app.runPromise(
                Effect.flatMap(Queries, (queries) => queries.changes(a.orgId, t - 1)),
            )) as { event: string }[];
        expect((await events()).map((c) => c.event)).toEqual(["down", "down"]);
        at.answers[SUMMARY] = summary([component("API")]);
        await sweep(hours(26));
        expect((await events()).map((c) => c.event)).toEqual(["up", "down", "down"]);
        expect(mails.map((m) => m.subject)).toEqual([
            expect.stringContaining("Pay is down"),
            expect.stringContaining("Pay is back up"),
        ]);
        expect(mails[1]!.text).toContain("26 h");
    });

    it("drops an old outage when other components are chosen, or it ended while one is gone", async () => {
        const { x, a, at, make, sweep } = await start({
            [SUMMARY]: summary([component("API", "major_outage"), component("Docs")]),
        });
        const { id } = await made(
            await make({ retries: 0, components: [{ id: "API", name: "" }] }),
        );
        const t = Date.now();
        await sweep(t);
        const crud = crudOf(a, "monitor");
        const last = async () =>
            (await a.call("/api/uptime/overview")).monitors[0].last.error as string;
        at.answers[SUMMARY] = () => new Response("", { status: 503 });
        await expectStatus(await crud.update(id, { components: [{ id: "Docs", name: "" }] }), 200);
        await sweep(t + 2 * MINUTE);
        await sweep(t + 4 * MINUTE);
        expect(await last()).toStartWith("Cannot read the status page");
        at.answers[SUMMARY] = summary([component("API", "major_outage"), component("Docs")]);
        await sweep(t + 6 * MINUTE);
        await x.db.update(monitors).set({
            components: [
                { id: "id-API", name: "API" },
                { id: "id-Docs", name: "Docs" },
            ],
        });
        await sweep(t + 8 * MINUTE);
        expect(await last()).toBe("Major outage: API");
        at.answers[SUMMARY] = summary([component("API")]);
        await sweep(t + 10 * MINUTE);
        expect(await last()).toBe("Cannot read the status page: it no longer lists Docs");
    });

    it("asks for the newest outage of the page, not the first of the incident", async () => {
        const { a, at, make, sweep } = await start({
            [SUMMARY]: summary([component("API", "partial_outage")]),
        });
        await made(await make({ retries: 0 }));
        const t = Date.now();
        await sweep(t);
        at.answers[SUMMARY] = summary([component("Web", "major_outage")]);
        await sweep(t + 2 * MINUTE);
        at.answers[SUMMARY] = () => new Response("", { status: 503 });
        await sweep(t + 4 * MINUTE);
        await sweep(t + 6 * MINUTE);
        const { last } = (await a.call("/api/uptime/overview")).monitors[0];
        expect(last.error).toBe(
            "Major outage: Web, as last reported. Cannot read the status page: it answered with status 503",
        );
    });

    it("tells the channels that the second notice replaces the first, and never sends the first late", async () => {
        // A real backoff: with the tests' 1 ms, one drain can use up every attempt.
        const { x, at, make } = await start(
            { [SUMMARY]: summary([]) },
            { dispatch: { timer: false } },
        );
        await made(await make({ retries: 0 }));
        const t = Date.now() + MINUTE;
        const hook = "https://hooks.slack.test/x";
        x.notifier.failing.add(hook);
        at.answers[SUMMARY] = () => new Response("", { status: 503 });
        await x.checkDue(t);
        await x.app.events!.drain();
        x.notifier.failing.delete(hook);
        at.answers[SUMMARY] = summary([component("API", "major_outage")]);
        await x.checkDue(t + 2 * MINUTE);
        // The first notice's retry is due now, and is delivered in this same settle.
        try {
            setSystemTime(new Date(Date.now() + MINUTE));
            await x.settle();
        } finally {
            setSystemTime();
        }
        expect(x.notifier.sent.map((s) => s.notice)).toMatchObject([
            { title: "[DOWN] Pay", replaces: true },
        ]);
    });

    it("asks a failing page once for fifty monitors made in one call", async () => {
        const { at, make } = await start({ [SUMMARY]: () => new Response("", { status: 500 }) });
        for (let i = 0; i < 50; i++) expect((await make()).status).toBe(400);
        expect(at.seen.length).toBeLessThanOrEqual(4);
    });

    it("holds no database connection while a page hangs", async () => {
        const { x, a, make } = await start({});
        const hanging = Array.from({ length: 12 }, () =>
            provider({ [SUMMARY]: () => new Promise<Response>(() => {}) }),
        );
        const saves = hanging.map((p) => make({ url: p.url }));
        await Bun.sleep(300);
        const started = performance.now();
        await x.addMonitor(a, { name: "other" });
        expect(performance.now() - started).toBeLessThan(2000);
        for (const s of servers.splice(0)) s.stop(true);
        for (const save of saves) expect((await save).status).toBe(400);
    });

    it("shows no outage in public at any moment of an unreadable page", async () => {
        const { x, a, at, make } = await start({ [SUMMARY]: summary([]) });
        const { id } = await made(await make({ retries: 0 }));
        await a.call("/api/uptime/status-page", {
            slug: "ours",
            title: "Ours",
            description: "",
            groups: [{ name: "G", monitorIds: [id] }],
        });
        at.answers[SUMMARY] = () => new Response("", { status: 503 });
        await x.checkDue(Date.now() + 2 * MINUTE);
        // The events of the check are not delivered yet.
        const page = await (await x.send("/api/uptime/public-status?slug=ours", "GET")).json();
        expect(page.groups[0].monitors[0].state).toBe("unknown");
    });

    it("mails one down and one up for an outage that was silent for a while", async () => {
        const { x, a, at, make, sweep, mails } = await start({
            [SUMMARY]: summary([component("API", "major_outage")]),
        });
        const { id } = await made(await make({ retries: 0 }));
        const ours = await a.call("/api/uptime/status-page", {
            slug: "ours",
            title: "Ours",
            description: "",
            emailUpdates: "all",
            groups: [{ name: "G", monitorIds: [id] }],
        });
        await x.db.insert(statusSubscribers).values({
            orgId: a.orgId,
            pageId: ours.id,
            email: "v@example.com",
            confirmedAt: 1,
            mailedAt: 1,
        });
        const t = Date.now();
        const hours = (n: number) => t + n * 60 * MINUTE;
        await sweep(t);
        at.answers[SUMMARY] = () => new Response("", { status: 503 });
        await sweep(hours(25));
        at.answers[SUMMARY] = summary([component("API", "major_outage")]);
        await sweep(hours(26));
        at.answers[SUMMARY] = summary([component("API")]);
        await sweep(hours(27));
        expect(mails.map((m) => m.subject)).toEqual([
            expect.stringContaining("Pay is down"),
            expect.stringContaining("Pay is back up"),
        ]);
        expect(mails[1]!.text).toContain("27 h");
    });

    it("lets a rename through while someone else changes the address, and no other change", async () => {
        const { x, a, make, row } = await start({ [SUMMARY]: summary([]) });
        const { id } = await made(await make());
        const crud = crudOf(a, "monitor");
        const { resolve } = net;
        const during = async (change: Record<string, unknown>, url: string) => {
            const reading = Promise.withResolvers<void>();
            const going = Promise.withResolvers<void>();
            net.resolve = async (host) => {
                reading.resolve();
                await going.promise;
                return resolve(host);
            };
            const saving = crud.update(id, change);
            await reading.promise;
            await x.db.update(monitors).set({ url }).where(eq(monitors.id, id));
            going.resolve();
            return saving.finally(() => (net.resolve = resolve));
        };
        await expectStatus(await during({ name: "New" }, "http://one.test/"), 200);
        expect(await row(id)).toMatchObject({ name: "New", url: "http://one.test/" });
        await expectStatus(await during({ components: [] }, "http://two.test/"), 409);
    });

    it("does not lose a choice of components to a change that was made at the same time", async () => {
        const pages = summary([component("API"), component("Web")]);
        const { a, make, row } = await start({ [SUMMARY]: pages });
        const elsewhere = provider({ [SUMMARY]: pages });
        // Read already, so what waits for a name below is the save itself.
        await a.call("/api/uptime/look-at-status-page", { url: elsewhere.url });
        const crud = crudOf(a, "monitor");
        const pick = (name: string) => ({ components: [{ id: `id-${name}`, name: "" }] });
        const { resolve } = net;
        /** The first is held up between what it read and its write, and the second is saved in that time. */
        const both = async (first: Record<string, unknown>, second: Record<string, unknown>) => {
            const { id } = await made(await make());
            const reading = Promise.withResolvers<void>();
            const going = Promise.withResolvers<void>();
            let held = false;
            net.resolve = async (host) => {
                if (!held) {
                    held = true;
                    reading.resolve();
                    await going.promise;
                }
                return resolve(host);
            };
            const saving = crud.update(id, first);
            await reading.promise;
            await expectStatus(await crud.update(id, second), 200);
            going.resolve();
            const { status } = await saving.finally(() => (net.resolve = resolve));
            const { components } = await row(id);
            return [status, components.map((c: { name: string }) => c.name)];
        };
        expect(await both({ url: elsewhere.url }, pick("API"))).toEqual([409, ["API"]]);
        expect(await both(pick("Web"), pick("API"))).toEqual([409, ["API"]]);
        expect(await both({ name: "New" }, pick("API"))).toEqual([200, ["API"]]);
        // The same change, sent twice.
        expect(await both(pick("API"), pick("API"))).toEqual([200, ["API"]]);
        const moved = { url: elsewhere.url, ...pick("Web") };
        expect(await both(moved, moved)).toEqual([200, ["Web"]]);
    });

    it("uses a newer answer for a sweep that began before it, and counts it once", async () => {
        const { x, at, make, row } = await start({ [SUMMARY]: summary([]) });
        const { id } = await made(await make({ retries: 5 }));
        await made(await make({ name: "Second" }));
        at.answers[SUMMARY] = () => new Response("", { status: 503 });
        const later = Date.now() + 2 * MINUTE;
        at.seen.length = 0;
        const [first, other] = await x.rows(monitors);
        const checks = await x.app.runPromise(Checks);
        await x.app.runPromise(checks.checkMonitor(other.id === id ? first : other, later + 2000));
        await x.app.runPromise(checks.checkMonitor(await row(id), later));
        await x.app.runPromise(checks.checkMonitor(await row(id), later + 20_000));
        expect(at.seen).toHaveLength(1);
        expect((await row(id)).failures).toBe(1);
    });

    it("drops the answer for a page the monitor no longer follows", async () => {
        const { x, a, at, make, row } = await start({ [SUMMARY]: summary([component("API")]) });
        const { id } = await made(await make({ retries: 0 }));
        const elsewhere = provider({ [SUMMARY]: summary([]) });
        const asked = Promise.withResolvers<void>();
        const going = Promise.withResolvers<void>();
        at.answers[SUMMARY] = async () => {
            asked.resolve();
            await going.promise;
            return Response.json(summary([component("API", "major_outage")]));
        };
        const slow = x.checkDue(Date.now() + 2 * MINUTE);
        await asked.promise;
        await expectStatus(await crudOf(a, "monitor").update(id, { url: elsewhere.url }), 200);
        going.resolve();
        await slow;
        expect(await row(id)).toMatchObject({ state: "pending", failures: 0, lastCheckedAt: null });
        expect(await x.rows(checks)).toHaveLength(0);
    });

    it("says that the page can be read again when that is all that happened", async () => {
        const { x, at, make, sweep } = await start({ [SUMMARY]: summary([]) });
        await made(await make({ retries: 0, resendMinutes: 1 }));
        const t = Date.now();
        at.answers[SUMMARY] = () => new Response("", { status: 503 });
        await sweep(t + MINUTE);
        await sweep(t + 2 * MINUTE);
        expect(x.notifier.sent).toHaveLength(2);
        expect(x.notifier.sent[1]!.notice.text).not.toContain("still down");
        at.answers[SUMMARY] = summary([]);
        await sweep(t + 3 * MINUTE);
        expect(x.notifier.sent.at(-1)!.notice.text).toBe(
            "Pay: the status page can be read again after 2 min, and reports no outage.",
        );
    });

    it("follows chosen components, by the page's own names, and keeps them while the page is away", async () => {
        const { a, at, make, row, sweep } = await start({
            [SUMMARY]: summary([component("API"), component("Docs", "major_outage")]),
        });
        const refused = await make({ components: [{ id: "Nope", name: "" }] });
        expect(refused.status).toBe(400);
        expect(await refused.text()).toContain("does not list Nope");
        const { id } = await made(
            await make({ components: [{ id: "api", name: "<b>mine</b>" }], retries: 0 }),
        );
        expect((await row(id)).components).toEqual([{ id: "id-API", name: "API" }]);
        await sweep(Date.now());
        expect((await row(id)).state).toBe("up");
        const crud = crudOf(a, "monitor");
        await expectStatus(
            await crud.update(id, { components: [{ id: "id-Docs", name: "" }] }),
            200,
        );
        await sweep(Date.now());
        expect((await row(id)).state).toBe("down");
        at.answers[SUMMARY] = () => new Response("", { status: 500 });
        // The good answer is kept for a minute: the failure takes its place.
        const later = Date.now() + 2 * MINUTE;
        await sweep(later);
        await expectStatus(
            await crud.update(id, {
                name: "Docs",
                url: at.url.replace("http://", "HTTP://").replace(/\/$/, "/history"),
                components: [
                    { id: "id-Docs", name: "" },
                    { id: "id-Docs", name: "" },
                ],
            }),
            200,
        );
        // Nothing about the page changed, so its last answer is not counted once more.
        expect(await row(id)).toMatchObject({
            url: at.url,
            components: [{ id: "id-Docs", name: "Docs" }],
            lastCheckedAt: later,
        });
        const elsewhere = provider({ [SUMMARY]: summary([component("API")]) });
        const moved = await crud.update(id, { url: elsewhere.url });
        expect(moved.status).toBe(400);
        await expectStatus(await crud.update(id, { url: elsewhere.url, components: [] }), 200);
        expect((await row(id)).url).toBe(elsewhere.url);
    });

    it("saves with the answer it read before, also when that turns a minute old on the way", async () => {
        const { at, make } = await start({ [SUMMARY]: summary([]) });
        await made(await make());
        const read = Date.now();
        at.answers[SUMMARY] = () => new Promise<Response>(() => {});
        const { resolve } = net;
        // The address is looked up between the read before the transaction and the one inside it.
        net.resolve = async (host) => {
            setSystemTime(read + MINUTE + 5000);
            return resolve(host);
        };
        setSystemTime(read + MINUTE - 5000);
        const started = performance.now();
        await made(await make({ name: "Second" }).finally(() => (net.resolve = resolve)));
        expect(performance.now() - started).toBeLessThan(3000);
        expect(at.seen).toHaveLength(1);
    });

    it("answers 400 to an update of nothing but null, and does not ask the page for it", async () => {
        const { a, at, make, row } = await start({ [SUMMARY]: summary([component("API")]) });
        const { id } = await made(await make({ components: [{ id: "API", name: "" }] }));
        const before = await row(id);
        at.seen.length = 0;
        const crud = crudOf(a, "monitor");
        for (const nothing of [
            { url: null },
            { components: null },
            { degradedIsDown: null },
            { url: null, components: null, name: null },
        ])
            await expectStatus(await crud.update(id, nothing), 400);
        expect(await row(id)).toEqual(before);
        await expectStatus(await crud.update(id, { name: "New", url: null }), 200);
        expect(await row(id)).toEqual({ ...before, name: "New" });
        expect(at.seen).toEqual([]);
    });

    it("reads another Wakebird, by its slug, and not one behind a password", async () => {
        const { x, a, sweep } = await start({});
        const site = await x.addMonitor(a, { name: "API", type: "push", url: "", retries: 0 });
        const page = await a.call("/api/uptime/status-page", {
            slug: "theirs",
            title: "Theirs",
            description: "",
            groups: [{ name: "Core", monitorIds: [site.id] }],
        });
        const server = Bun.serve({ port: 0, fetch: (request) => x.app.handle(request) });
        servers.push(server);
        const url = `http://status.test:${server.port}/status/theirs`;
        const read = async () => {
            const seen = await look(url);
            return "error" in seen ? seen.error : { ...seen.page, says: verdict(seen.page, whole) };
        };
        expect(await read()).toMatchObject({ kind: "wakebird", name: "Theirs", url, says: null });
        await a.call("/api/uptime/status-page", {
            slug: "empty",
            title: "Empty",
            description: "",
            groups: [],
        });
        const empty = pageOf(await look(url.replace("theirs", "empty")));
        expect(verdict(empty, whole)).toContain("a state Wakebird does not know");
        await sweep(Date.now() + 10 * MINUTE);
        expect(await read()).toMatchObject({
            parts: [{ id: "Core/API", name: "API", group: "Core" }],
            says: "Outage: API",
        });
        await a.call("/api/uptime/set-page-password", { id: page.id, password: "hunter22" });
        expect(await read()).toBe("the page asks for a password");
    });

    it("has no locations: this server reads the page", async () => {
        const { x, a, make } = await start({ [SUMMARY]: summary([component("API")]) });
        const { id: location } = await a.call("/api/uptime/add-location", { name: "Frankfurt" });
        const refused = await make({ locationIds: ["server", location] });
        expect(refused.status).toBe(400);
        expect(await refused.text()).toContain("Monitors of type statuspage have no locations");
        const { id } = await made(await make({ locationIds: ["server"] }));
        const update = (monitor: string, data: unknown) =>
            crudOf(a, "monitor").update(monitor, data as never);
        expect((await update(id, { locationIds: [location] })).status).toBe(400);
        const site = await x.addMonitor(a, { locationIds: [location] });
        expect((await update(site.id, { type: "statuspage" })).status).toBe(400);
        const rows = (await x.rows(monitors)) as any[];
        expect(rows.map((m) => [m.type, m.locationIds]).sort()).toEqual([
            ["http", [location]],
            ["statuspage", []],
        ]);
    });

    it("is made by an agent only when it says so", () => {
        expect(monitorFields({ url: "https://www.githubstatus.com" }).type).toBe("http");
        expect(monitorFields({ url: "https://acme.statuspage.io/" }).type).toBe("http");
        expect(
            monitorFields({ url: "status.test", type: "statuspage", components: ["API"] }),
        ).toMatchObject({
            type: "statuspage",
            url: "https://status.test",
            components: [{ id: "API", name: "" }],
        });
    });

    it("can be set up, read and changed by an agent", async () => {
        const { x, a, at } = await start({
            [SUMMARY]: summary([component("API"), component("Docs")]),
        });
        const agent = async (access: "read" | "write") => {
            const { key } = await a.call("/api/uptime/create-api-key", { name: "agent", access });
            return async (name: string, args: unknown) => {
                const response = await x.send(
                    "/mcp",
                    "POST",
                    {
                        jsonrpc: "2.0",
                        id: 1,
                        method: "tools/call",
                        params: { name, arguments: args },
                    },
                    { accept: "application/json, text/event-stream", "x-api-key": key },
                );
                const { result } = (await response.json()) as any;
                const text = result.content[0].text as string;
                return result.isError ? text : JSON.parse(text);
            };
        };
        const [tool, reader] = [await agent("write"), await agent("read")];
        expect(await reader("read_status_page", { url: at.url })).toContain("read-only");
        expect(await tool("read_status_page", { url: at.url })).toMatchObject({
            kind: "Atlassian Statuspage",
            components: [{ name: "API" }, { name: "Docs" }],
        });
        const { results } = await tool("create_monitors", {
            monitors: [
                { url: at.url },
                { url: at.url, type: "statuspage", components: ["docs"], degradedIsDown: true },
                { url: at.url, type: "statuspage", components: ["Nope"] },
                { url: at.url, type: "statuspage", locationIds: ["elsewhere"] },
            ],
        });
        expect(results).toMatchObject([
            { ok: true, type: "http" },
            { ok: true, type: "statuspage" },
            { ok: false, error: expect.stringContaining("does not list Nope") },
            { ok: false, error: expect.stringContaining("have no locations") },
        ]);
        const { id } = results[1];
        expect(await tool("get_monitor", { id })).toMatchObject({
            target: at.url,
            components: ["Docs"],
            degradedIsDown: true,
        });
        await tool("update_monitor", { id, components: [] });
        expect(await tool("get_monitor", { id })).toMatchObject({ components: [] });
    });
});
