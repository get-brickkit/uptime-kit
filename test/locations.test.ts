import { describe, expect, it, setSystemTime } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { member, user } from "../src/auth-schema";
import { combine, nextState } from "../src/logic";
import {
    brokenNotice,
    downNotice,
    Mailer,
    outgoing,
    offlineNotice,
    onlineNotice,
    type Mail,
    Notifier,
    NotifyFailed,
} from "../src/notify";
import { Probe } from "../src/probe";
import { PROTOCOL, type SyncResponse } from "../src/protocol";
import {
    channels,
    checks,
    dailyStats,
    incidents,
    locationChecks,
    locations,
    monitors,
} from "../src/schema";
import { isRefusedAddress } from "../src/ssrf";
import { countVotes, decide, type Votes } from "../src/votes";
import postgres from "postgres";
import { describeDatabase, TEST_DATABASE_URL } from "./db";
import { crudOf, expectStatus, fakeNet, fakeProbe, open, world, type Account } from "./helpers";

const suite = describeDatabase;

type Opened = Awaited<ReturnType<typeof open>>;

const outcome = (ok: boolean, extra: Record<string, unknown> = {}) => ({
    ok,
    status: ok ? 200 : null,
    latencyMs: ok ? 40 : 0,
    certDaysLeft: null,
    error: ok ? null : "connection refused",
    timing: null,
    ...extra,
});

const outcomeOf = (ok: boolean) => ({
    ok,
    status: null,
    latencyMs: ok ? 40 : 0,
    certDaysLeft: null,
    error: null as string | null,
});

async function location(x: Opened, owner: Account, name: string) {
    const made = await owner.call<{ id: string; token: string; command: string }>(
        "/api/uptime/add-location",
        { name },
    );
    const sync = (results: unknown[] = [], extra: Record<string, unknown> = {}) =>
        x.send(
            "/api/worker/sync",
            "POST",
            { protocol: PROTOCOL, slots: 64, results, ...extra },
            { authorization: `Bearer ${made.token}` },
        );
    const call = async (results: unknown[] = []) => {
        const response = await sync(results);
        await expectStatus(response, 200);
        return (await response.json()) as SyncResponse;
    };
    const answer = async (ok: boolean, extra: Record<string, unknown> = {}) => {
        const { jobs } = await call();
        // No slots: a job that came up just now stays for the next call.
        const results = jobs.map((j) => ({ lease: j.lease, ...outcome(ok, extra) }));
        await expectStatus(await sync(results, { slots: 0 }), 200);
        return jobs;
    };
    await call();
    return { ...made, sync, call, answer };
}

const mailbox = () => {
    const mail: Mail[] = [];
    return {
        mail,
        layer: Layer.succeed(Mailer, { send: (m) => Effect.sync(() => void mail.push(m)) }),
    };
};

async function start(options?: Parameters<typeof open>[0]) {
    const x = await open(options);
    const a = await x.signUp();
    const fra = await location(x, a, "Frankfurt");
    const bom = await location(x, a, "Mumbai");
    const add = (fields: Record<string, unknown> = {}) =>
        x.addMonitor(a, {
            locationIds: ["server", fra.id, bom.id],
            retries: 0,
            ...fields,
        });
    const view = async () => (await a.call("/api/uptime/overview")).monitors[0];
    return { x, a, fra, bom, add, view };
}

/** Far enough ahead that every location has been silent too long, and past the grace after a start. */
const later = () => Date.now() + 120_000;

const verdict = (...args: Parameters<typeof combine>) => {
    const made = combine(...args);
    if (!made) throw new Error("undecided");
    return made;
};

describe("one verdict from several locations", () => {
    const report = (name: string, ok: boolean, latencyMs = ok ? 40 : 0, error = "no reply") => ({
        name,
        outcome: { ok, status: null, latencyMs, certDaysLeft: null, error: ok ? null : error },
    });
    const three = [report("This server", true, 10), report("A", false), report("B", false)];

    it.each([
        ["any", [true, true, false], false],
        ["any", [true, true, true], true],
        ["most", [true, false, false], false],
        ["most", [true, true, false], true],
        ["most", [true, false], true],
        ["most", [false, false], false],
        ["all", [false, false, true], true],
        ["all", [false, false, false], false],
    ] as const)("%s of %j is up: %p", (rule, oks, up) => {
        expect(
            verdict(
                rule,
                oks.map((ok, i) => report(`l${i}`, ok)),
            ).ok,
        ).toBe(up);
    });

    it("averages the measured checks only, so the parts never add up to more than the total", () => {
        const at = (latencyMs: number, waitMs: number | null) => ({
            name: "x",
            outcome: {
                ...report("x", true, latencyMs).outcome,
                timing:
                    waitMs === null
                        ? null
                        : { dnsMs: null, connectMs: null, tlsMs: null, waitMs, downloadMs: null },
            },
        });
        const { latencyMs, timing } = verdict("most", [at(100, 90), at(300, 290), at(5, null)]);
        expect([latencyMs, timing?.waitMs]).toEqual([200, 190]);
    });

    it("says where it is down from and where it is not, and takes its figures from the failing side", () => {
        expect(verdict("most", three)).toMatchObject({
            ok: false,
            latencyMs: 0,
            error: "Down from A and B, up from This server: no reply",
        });
        expect(
            verdict("most", [report("A", false), report("B", false, 0, "timed out after 10s")])
                .error,
        ).toBe("Down from A and B: A: no reply; B: timed out after 10s");
        const silent = {
            ...report("C", false),
            outcome: { ...report("C", false).outcome, error: null },
        };
        expect(verdict("any", [report("A", false), silent]).error).toBe(
            "Down from A and C: A: no reply; C: check failed",
        );
        expect(verdict("all", three)).toMatchObject({ ok: true, latencyMs: 10, error: null });
    });

    it("warns of the certificate closest to its end", () => {
        const cert = (certDaysLeft: number) => ({
            name: "x",
            outcome: { ...report("x", true).outcome, certDaysLeft },
        });
        expect(verdict("most", [cert(30), cert(3)]).certDaysLeft).toBe(3);
    });
});

describe("a missing answer", () => {
    const RULES = ["any", "most", "all"] as const;
    const MIN = 60_000;
    const KINDS = ["pass", "fail", "silent", "offline short", "offline long"] as const;
    type Kind = (typeof KINDS)[number];
    /** Every way to give 1 to 4 locations one of the kinds. */
    const tables = [1, 2, 3, 4].flatMap((n) =>
        Array.from({ length: KINDS.length ** n }, (_, i) =>
            Array.from({ length: n }, (_, at) => KINDS[Math.floor(i / KINDS.length ** at) % 5]!),
        ),
    );
    const isDown = (rule: (typeof RULES)[number], votes: readonly boolean[]) => {
        const failed = votes.filter((ok) => !ok).length;
        return rule === "any"
            ? failed > 0
            : rule === "all"
              ? failed === votes.length
              : failed > votes.length / 2;
    };
    /** The rule in other words: give the missing answers every value they could have. */
    const expected = (rule: (typeof RULES)[number], kinds: readonly Kind[]) => {
        let worlds: boolean[][] = [[]];
        for (const kind of kinds) {
            if (kind === "offline long") continue;
            const could = kind === "pass" ? [true] : kind === "fail" ? [false] : [true, false];
            worlds = worlds.flatMap((w) => could.map((ok) => [...w, ok]));
        }
        if (!kinds.some((k) => k === "pass" || k === "fail")) return null;
        const downs = new Set(worlds.map((w) => isDown(rule, w)));
        return downs.size > 1 ? null : downs.has(true) ? "down" : "up";
    };

    it("decides only when it could not change the result, for 1 to 4 locations", () => {
        const boot = 0;
        const roundAt = 1_000 * MIN;
        let undecided = 0;
        for (const rule of RULES)
            for (const kinds of tables)
                for (const state of ["up", "down"] as const) {
                    const ids = kinds.map((_, i) => `l${i}`);
                    const missing = (min: number) => ({
                        silentMs: (min - 1) * MIN,
                        last: roundAt - MIN,
                    });
                    const votes = Object.fromEntries(
                        kinds.map((k, i) => [
                            ids[i]!,
                            k === "offline short"
                                ? missing(9)
                                : k === "offline long"
                                  ? missing(10)
                                  : null,
                        ]),
                    );
                    const answers = ids.filter((_, i) => ["pass", "fail"].includes(kinds[i]!));
                    const { silent } = countVotes(ids, votes, new Set(answers), roundAt, boot);
                    const outcome = combine(
                        rule,
                        answers.map((id) => {
                            const ok = kinds[ids.indexOf(id)] === "pass";
                            return {
                                name: id,
                                outcome: { ...outcomeOf(ok), error: ok ? null : "no reply" },
                            };
                        }),
                        silent,
                    );
                    const got = outcome && (outcome.ok ? "up" : "down");
                    const want = expected(rule, kinds);
                    if (got !== want) throw new Error(`${rule} ${kinds}: ${got}, not ${want}`);
                    if (outcome === null) undecided++;
                    else
                        expect(
                            nextState({ state, failures: 0, retries: 0 }, outcome.ok, false).state,
                        ).toBe(outcome.ok ? "up" : "down");
                }
        expect(tables).toHaveLength(780);
        expect(undecided).toBeGreaterThan(0);
    });

    it("never lets the server alone say down while the others may only be out of reach", () => {
        const own = [{ name: "This server", outcome: { ...outcomeOf(false), error: "no route" } }];
        for (const rule of ["most", "all"] as const)
            expect(combine(rule, own, ["Frankfurt"])).toBeNull();
        expect(combine("any", own, ["Frankfurt"])).toMatchObject({
            ok: false,
            error: "Down from This server, no answer from Frankfurt: no route",
        });
    });

    it("does not count the time the server was off, and keeps what it counted before", () => {
        const boot = 1_000 * MIN;
        const votes = { a: { silentMs: 8 * MIN, last: boot - 52 * MIN }, b: null };
        const at = (min: number, before: Votes) =>
            countVotes(["a", "b"], before, new Set(), boot + min * MIN, boot);
        // 8 minutes of silence before it stopped, and 52 minutes off.
        const first = at(1, votes);
        expect(first.silent).toEqual(["a", "b"]);
        expect(at(2, first.votes).silent).toEqual(["a", "b"]);
        expect(at(3, first.votes).silent).toEqual(["b"]);
        // A round that was open when it stopped: nobody could answer it.
        const open = countVotes(["a", "b"], votes, new Set(), boot - 30 * MIN, boot);
        expect(open.silent).toEqual(["a", "b"]);
        expect(open.votes.a).toMatchObject({ silentMs: 8 * MIN });
    });

    it("counts only the time in which it was asked, not an hour between checks or a jump of the clock", () => {
        const after = (gaps: number[]) => {
            let at = 1_000 * MIN;
            let now = countVotes(["a"], { a: null }, new Set(), at, 0);
            for (const gap of gaps)
                now = countVotes(["a"], now.votes, new Set(), (at += gap * MIN), 0);
            return now.silent;
        };
        expect(after([60])).toEqual(["a"]);
        expect(after([-600, 600])).toEqual(["a"]);
        expect(after(Array(9).fill(1))).toEqual(["a"]);
        expect(after(Array(10).fill(1))).toEqual([]);
        expect(after([-600, ...Array(10).fill(1)])).toEqual([]);
    });

    it("cannot hide an outage for more than 20 minutes when weak locations answer in turn", () => {
        const report = (name: string, ok = false) => ({ name, outcome: outcomeOf(ok) });
        const own = report("server");
        const fresh = { undecidedAt: null as number | null, undecidedMs: 0 };
        const step = (
            before: typeof fresh,
            min: number,
            reports = [own, report("a")],
            silent = ["b"],
            boot = -1,
        ) => decide({ locationRule: "all", ...before }, reports, silent, min * MIN, boot);
        const run = (from: number, to: number, before = fresh) => {
            let now = { outcome: null as ReturnType<typeof step>["outcome"], ...before };
            for (let min = from; min <= to; min++) {
                const weak = min % 2 ? ["a", "b"] : ["b", "a"];
                now = step(now, min, [own, report(weak[0]!)], [weak[1]!]);
            }
            return now;
        };
        expect(run(0, 19).outcome).toBeNull();
        const capped = run(0, 20);
        expect(capped.outcome).toMatchObject({ ok: false });
        // It goes on deciding, also after an hour in which nobody was asked.
        expect(step(capped, 21).outcome).toMatchObject({ ok: false });
        expect(step(capped, 80).outcome).toMatchObject({ ok: false });
        // Until all answer, or enough say up.
        const full = step(capped, 21, [own, report("a"), report("b")], []);
        expect(full.outcome).toMatchObject({ ok: false });
        expect(step(full, 22).outcome).toBeNull();
        const up = step(capped, 21, [report("server", true)], ["a", "b"]);
        expect(up.outcome).toMatchObject({ ok: true });
        expect(step(up, 22).outcome).toBeNull();
        // A "down" with one still silent does not end it.
        const most = { locationRule: "most" as const, undecidedAt: null, undecidedMs: 20 * MIN };
        const down = decide(most, [own, report("a")], ["b"], 21 * MIN, -1);
        expect(down).toMatchObject({ outcome: { ok: false }, undecidedMs: 20 * MIN });
        // An "up" of the cap itself does, or the server's own bad line would decide "down" alone a round later.
        const saved = decide(most, [own, report("a", true)], ["b"], 21 * MIN, -1);
        expect(saved.outcome).toMatchObject({ ok: true });
        const alone = decide({ ...most, ...saved }, [own], ["a", "b"], 22 * MIN, -1);
        expect(alone.outcome).toBeNull();
        // The time the server was off is not in it.
        expect(step(run(0, 19), 60, undefined, undefined, 50 * MIN).outcome).toBeNull();
        // Nor is a round with no answer at all.
        expect(step(run(0, 19), 40, [], ["server", "a", "b"])).toMatchObject({
            outcome: null,
            undecidedAt: 19 * MIN,
            undecidedMs: 19 * MIN,
        });
    });

    it("gives no vote before the first answer, and gives it back with the next one", () => {
        const gone = { silentMs: 11 * MIN, last: 11 * MIN };
        const seen = (answered: string[]) =>
            countVotes(["new", "old"], { old: gone }, new Set(answered), 12 * MIN, -1);
        expect(seen([]).silent).toEqual([]);
        expect(seen(["old", "new"]).votes).toEqual({ old: null, new: null });
    });

    it("keeps the reason short enough for every channel", () => {
        const many = Array.from({ length: 21 }, (_, i) => ({
            name: `${i} ${"n".repeat(57)}`,
            outcome: { ...outcomeOf(false), error: `${i} ${"e".repeat(190)}` },
        }));
        const { error } = verdict("most", many);
        expect(error!.length).toBeLessThanOrEqual(1000);
        expect(error).toContain("and 16 more");
        const notice = downNotice({ id: "m", name: "m".repeat(100) }, error!, 0);
        expect(`${notice.title}\n${notice.text}`.length).toBeLessThan(2000);
    });
});

suite("managing locations", () => {
    it("shows the token once, inside a docker run command, and keeps only a hash", async () => {
        const { x, a, fra } = await start();
        expect(fra.token).toMatch(/^wbw_[A-Za-z0-9_-]{43}$/);
        expect(fra.command).toContain("docker run");
        expect(fra.command).toContain("-e WAKEBIRD_ROLE=worker");
        expect(fra.command).toContain("-e WAKEBIRD_SERVER=http://localhost:5179");
        expect(fra.command).toContain(`-e WAKEBIRD_WORKER_TOKEN=${fra.token}`);
        const stored = JSON.stringify(await x.rows(locations));
        expect(stored).not.toContain(fra.token);
        const listed = JSON.stringify(await a.call("/api/uptime/locations"));
        expect(listed).not.toContain("wbw_");
        expect(listed).not.toContain("tokenHash");
        const { items } = JSON.parse(listed);
        expect(items.map((l: any) => [l.name, l.builtin, l.status])).toEqual([
            ["This server", true, "online"],
            ["Frankfurt", false, "online"],
            ["Mumbai", false, "online"],
        ]);
    });

    it("renames the server's own location, and never removes it", async () => {
        const { a } = await start();
        await a.call("/api/uptime/save-location", { id: "server", name: "Delhi" });
        const { items } = await a.call("/api/uptime/locations");
        expect(items[0]).toMatchObject({ id: "server", name: "Delhi", builtin: true });
        await expectStatus(await a.raw("/api/uptime/remove-location", { id: "server" }), 404);
    });

    it("lets only an owner or admin add, rename and remove, and only in their own team", async () => {
        const { x, a, fra, add } = await start();
        const stranger = await x.signUp("stranger@example.com");
        await expectStatus(
            await stranger.raw("/api/uptime/save-location", { id: fra.id, name: "mine" }),
            404,
        );
        await expectStatus(await stranger.raw("/api/uptime/remove-location", { id: fra.id }), 404);
        expect((await stranger.call("/api/uptime/locations")).items).toHaveLength(1);
        await expectStatus(
            await stranger.raw("/api/uptime/monitor", {
                name: "theirs",
                url: "https://x.test/",
                locationIds: [fra.id],
            }),
            400,
        );
        await x.db.update(member).set({ role: "member" }).where(eq(member.userId, a.id));
        await expectStatus(await a.raw("/api/uptime/add-location", { name: "no" }), 403);
        await expectStatus(
            await a.raw("/api/uptime/save-location", { id: fra.id, name: "no" }),
            403,
        );
        await expectStatus(await a.raw("/api/uptime/remove-location", { id: fra.id }), 403);
        // A member still chooses where a monitor is checked from.
        await add();
    });

    it("refuses a monitor that is not probed a location, and a channel of another team", async () => {
        const { x, a, fra, add } = await start();
        const monitor = crudOf(a, "monitor");
        const located = await add();
        for (const type of ["push", "alertmanager"]) {
            const fields = { name: "job", type };
            await expectStatus(
                await a.raw("/api/uptime/monitor", { ...fields, locationIds: ["server", fra.id] }),
                400,
            );
            const made = await a.call("/api/uptime/monitor", {
                ...fields,
                locationIds: ["server"],
            });
            expect(made.locationIds).toEqual([]);
            await expectStatus(await monitor.update(made.id, { locationIds: [fra.id] }), 400);
            // The type is fixed when a monitor is made, so a located one cannot turn into one of these.
            await expectStatus(await monitor.update(located.id, { type }), 400);
            await monitor.update(located.id, { type, name: "renamed" });
        }
        const rows = (await x.rows(monitors)) as any[];
        expect(rows.map((m) => [m.type, m.locationIds.length]).sort()).toEqual([
            ["alertmanager", 0],
            ["http", 3],
            ["push", 0],
        ]);
        const stranger = await x.signUp("stranger@example.com");
        const theirs = await stranger.call("/api/uptime/channel", {
            name: "hook",
            kind: "webhook",
            config: { url: "https://hooks.test/x" },
        });
        await expectStatus(
            await a.raw("/api/uptime/save-location", {
                id: fra.id,
                name: "Frankfurt",
                channelId: theirs.id,
            }),
            400,
        );
    });
});

suite("locations over MCP", () => {
    it("can be chosen for a monitor that is probed, and for no other", async () => {
        const { x, a, fra } = await start();
        const { key } = await a.call("/api/uptime/create-api-key", { name: "k", access: "write" });
        const tool = async (name: string, args: Record<string, unknown>) => {
            const response = await x.send(
                "/mcp",
                "POST",
                { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
                { accept: "application/json, text/event-stream", "x-api-key": key },
            );
            return ((await response.json()) as any).result;
        };
        const locationIds = ["server", fra.id];
        const { content } = await tool("create_monitors", {
            monitors: [
                { url: "https://a.test/", locationIds },
                { type: "alertmanager", locationIds },
                { type: "alertmanager" },
            ],
        });
        const { results } = JSON.parse(content[0].text);
        expect(results.map((r: any) => r.ok)).toEqual([true, false, true]);
        expect(JSON.stringify(results[1])).toContain(
            "Monitors of type alertmanager have no locations",
        );
        const changed = await tool("update_monitor", { id: results[2].id, locationIds });
        expect(changed.isError).toBe(true);
        const rows = (await x.rows(monitors)) as any[];
        expect(rows.map((m) => [m.type, m.locationIds]).sort()).toEqual([
            ["alertmanager", []],
            ["http", locationIds],
        ]);
    });
});

suite("a check that breaks at one location", () => {
    /** What a location of version 0.2.0 sends when the check itself crashed there. */
    const crash = { status: null, latencyMs: 0, error: "the check broke: boom" };
    /** With one round behind it, in which every location was up and so got its vote. */
    const voted = async (
        fields: Record<string, unknown>,
        options?: Parameters<typeof start>[0],
    ) => {
        const made = await start(options);
        const { x, fra, bom, add } = made;
        await add(fields);
        await x.checkDue();
        await fra.answer(true);
        await bom.answer(true);
        await x.db.update(monitors).set({ lastCheckedAt: 1 });
        return made;
    };
    const closed = (x: Opened) => x.sweep(Date.now() + 30_000);

    it("is no vote for down, also under the rule any", async () => {
        const { x, fra, bom, view } = await voted({ locationRule: "any" });
        await x.checkDue();
        await fra.answer(false, crash);
        await bom.answer(true);
        await closed(x);
        await x.settle();
        expect(await view()).toMatchObject({ state: "up", undecided: true });
        expect(await x.rows(incidents)).toEqual([]);
        expect(JSON.stringify(await x.rows(locationChecks))).not.toContain("broke");
    });

    it("leaves the decision to the others when they are enough", async () => {
        const { x, fra, bom, view } = await voted({ locationRule: "most" });
        x.world.down.add("https://site.test/");
        await x.checkDue();
        await fra.answer(false, crash);
        await bom.answer(false);
        await closed(x);
        expect((await view()).last.error).toBe(
            "Down from This server and Mumbai, no answer from Frankfurt: connection refused",
        );
    });

    it("still counts as a failure on the server itself", async () => {
        let breaks = false;
        const probe = Layer.effect(
            Probe,
            Effect.map(Probe, (real) => ({
                ...real,
                http: (target: Parameters<typeof real.http>[0]) =>
                    breaks ? Effect.die(new Error("boom")) : real.http(target),
            })),
        ).pipe(Layer.provide(fakeProbe(world())));
        const { x, fra, bom, view } = await voted({ locationRule: "any" }, { probe });
        breaks = true;
        await x.checkDue();
        await fra.answer(true);
        await bom.answer(true);
        expect((await view()).last.error).toBe(
            "Down from This server, up from Frankfurt and Mumbai: the check broke: boom",
        );
    });

    it("is a vote when a 0.2.0 worker broke on an answer of the site that is nested too deep", async () => {
        const { x, fra, bom, view } = await voted({ locationRule: "any" });
        await x.checkDue();
        const error = "the check broke: Maximum call stack size exceeded.";
        await fra.answer(false, { ...crash, error });
        await bom.answer(true);
        expect((await view()).last.error).toBe(
            `Down from Frankfurt, up from This server and Mumbai: ${error}`,
        );
    });

    it("does not open a round at every sweep while nobody answers, and does not look checked", async () => {
        const { x, fra, add, view } = await start();
        await add({ locationIds: [fra.id], intervalSec: 300 });
        const opened = async () => (await fra.call()).jobs.length;
        await x.checkDue();
        await fra.answer(true);
        const back = (ms: number) => x.db.update(monitors).set({ lastCheckedAt: Date.now() - ms });
        await back(1_000_000);
        await x.checkDue();
        expect(await opened()).toBe(1);
        await closed(x);
        for (let i = 0; i < 3; i++) {
            await x.checkDue();
            expect(await opened()).toBe(0);
        }
        expect(await view()).toMatchObject({ state: "up", unchecked: true, undecided: false });
        await x.db.update(monitors).set({ roundDeadline: Date.now() - 301_000 });
        await x.checkDue();
        expect(await fra.answer(true)).toHaveLength(1);
        expect(await view()).toMatchObject({ unchecked: false });
        await x.checkDue();
        expect(await opened()).toBe(0);
    });

    it.each([
        ["checked once a day", { state: "up", failures: 0 }],
        ["retried once a day", { state: "up", failures: 1 }],
    ] as const)("asks again within 5 minutes for a monitor that is %s", async (_, state) => {
        const { x, fra, add } = await start();
        const day = 86_400;
        await add({ locationIds: [fra.id], intervalSec: day, retryIntervalSec: day, retries: 3 });
        const opened = async () => {
            await x.checkDue();
            return (await fra.call()).jobs.length;
        };
        const unanswered = (sec: number) =>
            x.db.update(monitors).set({ roundDeadline: Date.now() - sec * 1000 });
        await x.db.update(monitors).set({ ...state, lastCheckedAt: 1 });
        expect(await opened()).toBe(1);
        await closed(x);
        await unanswered(290);
        expect(await opened()).toBe(0);
        await unanswered(301);
        // Answered this time, so the day counts again.
        await x.checkDue();
        expect(await fra.answer(true)).toHaveLength(1);
        await x.db.update(monitors).set({ ...state, lastCheckedAt: Date.now() - 301_000 });
        expect(await opened()).toBe(0);
    });

    it("waits after an unanswered round for an undecided monitor too", async () => {
        const { x, fra, add } = await start();
        await add({ locationIds: [fra.id], intervalSec: 300, retryIntervalSec: 60 });
        const opened = async () => {
            await x.checkDue();
            return (await fra.call()).jobs.length;
        };
        await x.db
            .update(monitors)
            .set({ lastCheckedAt: 1, undecidedAt: Date.now() - 120_000, undecidedMs: 1 });
        expect(await opened()).toBe(1);
        await closed(x);
        expect(await opened()).toBe(0);
        await x.db.update(monitors).set({ roundDeadline: Date.now() - 61_000 });
        expect(await opened()).toBe(1);
    });
});

suite("a monitor with no other location", () => {
    it("is checked as before: at once, with one row and no round", async () => {
        const { x, a, view } = await start();
        await x.addMonitor(a, { retries: 0 });
        x.world.down.add("https://site.test/");
        expect(await a.call("/api/uptime/check", { id: (await view()).id })).toMatchObject({
            ok: false,
            error: "connection refused",
        });
        expect(await x.rows(checks)).toHaveLength(1);
        expect(await x.rows(locationChecks)).toEqual([]);
        expect(await view()).toMatchObject({ state: "down", locationIds: [], unchecked: false });
        const [row] = (await x.rows(monitors)) as any[];
        expect(row.roundAt).toBeNull();
    });
});

suite("one sweep over every kind of monitor", () => {
    it("opens a round, probes, and looks at the alerts, though one of them breaks", async () => {
        const { x, a, add } = await start();
        const alerts = await x.addMonitor(a, { name: "alerts", type: "alertmanager", url: "" });
        await x.db.update(monitors).set({ alertLastCallAt: 1 }).where(eq(monitors.id, alerts.id));
        const broken = await add({ name: "broken" });
        const plain = await x.addMonitor(a, { name: "plain" });
        const located = await add({ name: "located" });
        const page = await x.addMonitor(a, { name: "page" });
        await x.db.update(monitors).set({ type: "statuspage" }).where(eq(monitors.id, page.id));
        const refuse = sql.raw(`check (monitor_id <> '${broken.id}')`);
        await x.db.execute(sql`alter table location_checks add constraint broken ${refuse}`);
        try {
            await x.checkDue();
        } finally {
            await x.db.execute(sql`alter table location_checks drop constraint broken`);
        }
        const checked = ((await x.rows(checks)) as any[]).map((c) => [c.monitorId, c.ok]);
        expect(Object.fromEntries(checked)).toEqual({
            [alerts.id]: true,
            [plain.id]: true,
            [page.id]: false,
        });
        const rounds = ((await x.rows(locationChecks)) as any[]).map((c) => c.monitorId);
        expect(rounds).toContain(located.id);
        expect(rounds).not.toContain(broken.id);
        expect(rounds).not.toContain(alerts.id);
    });
});

suite("two at once", () => {
    it("cannot take the last place twice, nor tell a pager twice that a location is back", async () => {
        const { x, a, fra } = await start();
        await x.db.insert(locations).values(
            Array.from({ length: 17 }, (_, i) => ({
                orgId: a.orgId,
                name: `l${i}`,
                tokenHash: `h${i}`,
            })),
        );
        const added = await Promise.all(
            ["one", "two", "three"].map((name) => a.raw("/api/uptime/add-location", { name })),
        );
        expect(added.map((r) => r.status).sort()).toEqual([200, 400, 400]);

        await x.db
            .update(locations)
            .set({ offlineSince: Date.now() })
            .where(eq(locations.id, fra.id));
        const pager = await a.call("/api/uptime/channel", {
            name: "pager",
            kind: "pagerduty",
            config: { routingKey: "r".repeat(32) },
        });
        await a.call("/api/uptime/save-location", {
            id: fra.id,
            name: "Frankfurt",
            channelId: pager.id,
        });
        await Promise.all([fra.sync(), fra.sync(), fra.sync()]);
        await x.settle();
        expect(x.notifier.sent.map((s) => s.notice.event)).toEqual(["location.online"]);
    });
});

suite("a round", () => {
    it("is not opened again by a sweep that comes while it is being recorded", async () => {
        const { x, a, fra } = await start();
        for (let i = 0; i < 12; i++)
            await x.addMonitor(a, {
                name: `m${i}`,
                url: `https://m${i}.test/`,
                locationIds: [fra.id],
            });
        await x.checkDue();
        const { jobs } = await fra.call();
        expect(jobs).toHaveLength(12);
        const results = jobs.map((j) => ({ lease: j.lease, ...outcome(true) }));
        let done = false;
        const sent = fra.sync(results, { slots: 0 }).finally(() => (done = true));
        while (!done) await x.checkDue();
        await expectStatus(await sent, 200);
        expect(((await x.rows(monitors)) as any[]).filter((m) => m.roundAt !== null)).toEqual([]);
        expect(await x.rows(checks)).toHaveLength(12);
    });

    it("asks every location, records one check and one daily figure, and alerts on the combined result", async () => {
        const { x, a, fra, bom, add, view } = await start();
        await add();
        await x.checkDue();
        expect((await view()).state).toBe("pending");
        await fra.answer(false);
        expect(await x.rows(checks)).toEqual([]);
        await bom.answer(false);
        await x.settle();
        expect(await x.rows(checks)).toHaveLength(1);
        expect(await x.rows(dailyStats)).toMatchObject([{ total: 1, up: 0 }]);
        expect(await x.rows(locationChecks)).toHaveLength(3);
        expect(await view()).toMatchObject({ state: "down", unchecked: false });
        expect(await x.rows(incidents)).toMatchObject([
            { reason: "Down from Frankfurt and Mumbai, up from This server: connection refused" },
        ]);
        const detail = await a.call(`/api/uptime/monitor-detail?id=${(await view()).id}`);
        expect(detail.locations.map((l: any) => [l.name, l.last.ok, l.recent.length])).toEqual([
            ["This server", true, 1],
            ["Frankfurt", false, 1],
            ["Mumbai", false, 1],
        ]);
    });

    it("still has its full time when slow probes held up the sweep that opens it", async () => {
        const { x, fra, bom, add, view } = await start();
        await add();
        await x.checkDue(Date.now() - 60_000);
        await fra.answer(true);
        await bom.answer(true);
        expect(await view()).toMatchObject({ state: "up" });
    });

    it("stays up when one of three fails, under most", async () => {
        const { x, fra, bom, add, view } = await start();
        await add();
        await x.checkDue();
        await fra.answer(false);
        await bom.answer(true);
        expect(await view()).toMatchObject({ state: "up", last: { latencyMs: 26 } });
    });

    it("sends a worker only what the check needs", async () => {
        const { x, fra, add } = await start();
        await add({
            name: "secret name",
            headers: [{ name: "Authorization", value: "Bearer abc" }],
            body: "ping",
        });
        await x.checkDue();
        const { jobs } = await fra.call();
        expect(jobs).toHaveLength(1);
        expect(Object.keys(jobs[0]!).sort()).toEqual(["lease", "monitor"]);
        expect(jobs[0]!.monitor).toMatchObject({
            url: "https://site.test/",
            headers: [{ name: "Authorization", value: "Bearer abc" }],
            body: "ping",
        });
        const sent = JSON.stringify(jobs);
        expect(sent).not.toContain("secret name");
        expect(sent).not.toContain("orgId");
        expect((await fra.call()).jobs).toEqual([]);
    });

    it("closes without a silent location at its deadline, and ignores its late result", async () => {
        const { x, fra, bom, add, view } = await start();
        await add({ timeoutMs: 1000 });
        await x.checkDue();
        const { jobs } = await bom.call();
        await fra.answer(false);
        await x.sweep();
        expect(await x.rows(checks)).toEqual([]);
        await x.sweep(Date.now() + 30_000);
        expect(await view()).toMatchObject({ state: "up" });
        expect(await x.rows(checks)).toHaveLength(1);
        await bom.call([{ lease: jobs[0]!.lease, ...outcome(false) }]);
        expect(await x.rows(checks)).toHaveLength(1);
        expect(await x.rows(locationChecks)).toHaveLength(2);
        expect((await view()).state).toBe("up");
    });

    it("ignores a repeated result and another location's lease", async () => {
        const { x, fra, bom, add } = await start();
        await add();
        await x.checkDue();
        const mine = (await fra.call()).jobs[0]!;
        await expectStatus(
            await bom.sync([{ lease: mine.lease, ...outcome(false) }], { slots: 0 }),
            200,
        );
        expect(
            ((await x.rows(locationChecks)) as any[]).filter((r) => r.reportedAt !== null),
        ).toHaveLength(1);
        const replayed = [{ lease: mine.lease, ...outcome(true) }];
        await fra.call(replayed);
        await fra.call([{ lease: mine.lease, ...outcome(false) }]);
        await bom.answer(true);
        await fra.call(replayed);
        expect(await x.rows(checks)).toMatchObject([{ ok: true }]);
        expect(await x.rows(dailyStats)).toMatchObject([{ total: 1, up: 1 }]);
    });

    it("refuses a result of the wrong shape, and keeps a long or odd error within bounds", async () => {
        const { x, fra, add } = await start();
        await add();
        await x.checkDue();
        const { jobs } = await fra.call();
        const lease = jobs[0]!.lease;
        await expectStatus(await fra.sync("none" as never), 400);
        for (const odd of [
            { lease, ok: "yes" },
            { lease, ...outcome(false, { latencyMs: 1e12 }) },
            7,
        ])
            await fra.call([odd]);
        const stored = async () =>
            ((await x.rows(locationChecks)) as any[]).find((r) => r.id === lease).reportedAt;
        expect(await stored()).toBeNull();
        await fra.call([
            {
                lease,
                ...outcome(false, {
                    error: `a\0${"b".repeat(600)}`,
                    timing: {
                        dnsMs: 1e15,
                        connectMs: 2.7,
                        tlsMs: -1,
                        waitMs: null,
                        downloadMs: null,
                    },
                }),
            },
        ]);
        const row = ((await x.rows(locationChecks)) as any[]).find((r) => r.id === lease);
        expect(row.error).toHaveLength(199);
        expect(row).toMatchObject({ dnsMs: null, connectMs: 2, tlsMs: null });
    });

    it("takes a certificate valid until the year 9999, and loses no good result to a bad one", async () => {
        const { x, a, fra } = await start();
        for (const name of ["far", "bad", "good"])
            await x.addMonitor(a, {
                name,
                type: "cert",
                url: `https://${name}.test/`,
                locationIds: [fra.id],
            });
        await x.checkDue();
        const { jobs } = await fra.call();
        const lease = (name: string) =>
            jobs.find((j) => j.monitor.url === `https://${name}.test/`)!.lease;
        await fra.call([
            { lease: lease("far"), ...outcome(true, { certDaysLeft: 2_912_084 }) },
            { lease: lease("bad"), ...outcome(true, { status: "teapot" }) },
            { lease: "a\0b", ...outcome(true) },
            { lease: lease("good"), ...outcome(true, { certDaysLeft: 30 }) },
        ]);
        const { monitors: list } = await a.call("/api/uptime/overview");
        expect(list.map((m: any) => [m.name, m.state, m.last?.certDaysLeft])).toEqual([
            ["far", "up", 1_000_000],
            ["bad", "pending", undefined],
            ["good", "up", 30],
        ]);
    });

    it("ends without an alert when its monitor is paused", async () => {
        const { x, a, fra, bom, add } = await start();
        const m = await add();
        x.world.down.add("https://site.test/");
        await x.checkDue();
        const { jobs } = await fra.call();
        await crudOf(a, "monitor").update(m.id, { paused: true });
        await fra.call([{ lease: jobs[0]!.lease, ...outcome(false) }]);
        await bom.answer(false);
        await x.sweep(Date.now() + 60_000);
        await x.settle();
        expect(await x.rows(checks)).toEqual([]);
        expect(await x.rows(incidents)).toEqual([]);
    });

    it("answers Check now with the combined result", async () => {
        const { a, fra, bom, add } = await start();
        // Paused: nothing but the button opens a round, as for any monitor.
        const m = await add({ locationRule: "any", paused: true });
        let done = false;
        const asked = a.call("/api/uptime/check", { id: m.id }).finally(() => (done = true));
        while (!done) {
            await fra.answer(true);
            await bom.answer(false);
            await Bun.sleep(100);
        }
        expect(await asked).toMatchObject({
            ok: false,
            error: "Down from Mumbai, up from This server and Frankfurt: connection refused",
        });
    });

    it("is dropped when the choice of locations changes, and leaves no rows with the monitor", async () => {
        const { x, a, fra, add } = await start();
        const m = await add();
        await x.checkDue();
        await crudOf(a, "monitor").update(m.id, { locationIds: [fra.id] });
        expect(((await x.rows(monitors)) as any[])[0].roundAt).toBeNull();
        expect(
            ((await x.rows(locationChecks)) as any[]).filter((r) => r.reportedAt === null),
        ).toEqual([]);
        await crudOf(a, "monitor").remove(m.id);
        expect(await x.rows(locationChecks)).toEqual([]);
    });

    it("keeps a day of each location's results", async () => {
        const { x, fra, bom, add } = await start();
        await add();
        await x.checkDue();
        await fra.answer(true);
        await bom.answer(true);
        await x.pruneLocations(Date.now() + 23 * 3_600_000);
        expect(await x.rows(locationChecks)).toHaveLength(3);
        await x.pruneLocations(Date.now() + 25 * 3_600_000);
        expect(await x.rows(locationChecks)).toEqual([]);
        expect(await x.rows(checks)).toHaveLength(1);
    });
});

suite("too few answers", () => {
    const MIN = 60_000;
    const row = async (x: Opened) => ((await x.rows(monitors)) as any[])[0];
    /** All three have answered once, so all three have a vote. */
    async function voting(fields: Record<string, unknown> = {}) {
        const s = await start();
        await s.add(fields);
        await s.x.checkDue();
        await s.fra.answer(true);
        await s.bom.answer(true);
        expect((await s.view()).state).toBe("up");
        return s;
    }

    it.each(["most", "all"])(
        "keep the state under %s when only the server can be heard, and for 10 minutes at most",
        async (locationRule) => {
            const { x, a, view } = await voting({ locationRule, intervalSec: 3600 });
            x.world.down.add("https://site.test/");
            const cut = Date.now() + 3600_000;
            await x.checkDue(cut);
            await x.settle();
            expect(await view()).toMatchObject({
                state: "up",
                failures: 0,
                undecided: true,
                unchecked: false,
            });
            expect(await x.rows(checks)).toHaveLength(1);
            expect(await x.rows(incidents)).toEqual([]);
            const key = (
                await a.call("/api/auth/api-key/create", { name: "ci", organizationId: a.orgId })
            ).key;
            const api = await x.send("/api/v1/monitors", "GET", undefined, {
                authorization: `Bearer ${key}`,
            });
            expect(((await api.json()) as any).monitors[0]).toMatchObject({ decided: false });
            // Asked again like a retry, not after an hour, and not at every sweep.
            await x.checkDue(cut + 5_000);
            expect((await row(x)).undecidedAt).toBe(cut);
            for (let s = 30; s < 600; s += 30) await x.checkDue(cut + s * 1000);
            await x.settle();
            expect((await view()).state).toBe("up");
            await x.checkDue(cut + 10 * MIN);
            await x.settle();
            expect(await view()).toMatchObject({ state: "down", undecided: false });
            expect(await x.rows(incidents)).toMatchObject([
                { reason: "Down from This server: connection refused" },
            ]);
        },
    );

    it("do not wait for ever for a location that calls and never answers", async () => {
        const { x, fra, view } = await voting({ timeoutMs: 1000 });
        x.world.down.add("https://site.test/");
        await x.db.update(locations).set({ lastSeenAt: Date.now() + 60 * MIN });
        const begin = Date.now() + 2 * MIN;
        for (let min = 0; min < 10; min++) {
            await x.checkDue(begin + min * MIN);
            await x.sweep(begin + min * MIN + 30_000);
            expect((await view()).state).toBe("up");
        }
        await x.checkDue(begin + 10 * MIN);
        await x.sweep(begin + 10 * MIN + 30_000);
        expect((await view()).state).toBe("down");
        // Its next answer gives the vote back.
        await x.db.update(monitors).set({ lastCheckedAt: null });
        await x.checkDue(begin + 12 * MIN);
        await fra.answer(true);
        await x.sweep(begin + 13 * MIN);
        expect((await row(x)).votes[fra.id]).toBeNull();
    });

    it("neither reset nor add to the failed tries", async () => {
        const { x, fra, bom, view } = await voting({ retries: 2, intervalSec: 20 });
        x.world.down.add("https://site.test/");
        const at = Date.now();
        await x.checkDue(at + 21_000);
        await fra.answer(false);
        await bom.answer(false);
        expect((await view()).failures).toBe(1);
        await x.checkDue(at + 3 * MIN);
        expect(await view()).toMatchObject({ failures: 1, undecided: true });
        await x.db.update(locations).set({ lastSeenAt: at + 5 * MIN });
        await x.checkDue(at + 4 * MIN);
        await fra.answer(false);
        await bom.answer(false);
        expect(await view()).toMatchObject({ failures: 2, state: "up", undecided: false });
    });

    it("count the first answer of a new location in the round it is given", async () => {
        const { x, fra, add, view } = await start();
        await add();
        x.world.down.add("https://site.test/");
        await x.checkDue();
        expect(await x.rows(checks)).toEqual([]);
        await fra.answer(true);
        expect(await x.rows(checks)).toEqual([]);
        await x.sweep(Date.now() + 30_000);
        // Two votes, one failure: the server was first, and did not decide alone.
        expect(await view()).toMatchObject({ state: "up" });
    });

    it("survive a restart: the silence before it counts, a round nobody could answer does not", async () => {
        const { x, a, fra, bom, view } = await voting();
        x.world.down.add("https://site.test/");
        const boot = Date.now() - process.uptime() * 1000;
        const [m] = (await x.rows(monitors)) as any[];
        const roundAt = Math.floor(boot - 40 * MIN);
        const silence = { silentMs: 9 * MIN, last: roundAt - MIN };
        await x.db.update(monitors).set({
            roundAt,
            roundDeadline: roundAt + 20_000,
            lastCheckedAt: null,
            votes: { server: null, [fra.id]: silence, [bom.id]: null },
        });
        await x.db
            .insert(locationChecks)
            .values([{ monitorId: m.id, locationId: bom.id, roundAt, leasedAt: roundAt }]);
        await x.sweep();
        expect((await row(x)).votes).toMatchObject({
            [fra.id]: { silentMs: 9 * MIN },
            [bom.id]: { silentMs: 0 },
        });
        const begin = Date.now() + 2 * MIN;
        await x.checkDue(begin);
        expect(await view()).toMatchObject({ state: "up", undecided: true });
        await x.checkDue(begin + 2 * MIN);
        await x.settle();
        // Frankfurt is past 10 minutes and Mumbai is not.
        expect(await view()).toMatchObject({ state: "up", undecided: true });
        expect((await a.call("/api/uptime/overview")).monitors).toHaveLength(1);
        for (let min = 4; min <= 10; min += 2) await x.checkDue(begin + min * MIN);
        expect((await view()).state).toBe("down");
    });

    it("do not let the server decide alone because one hourly check was missed before", async () => {
        const { x, fra, bom, view } = await voting({ intervalSec: 3600 });
        const at = Date.now();
        await x.db.update(locations).set({ lastSeenAt: at + 60 * MIN });
        await x.checkDue(at + 61 * MIN);
        await fra.answer(true);
        await x.sweep(at + 62 * MIN);
        expect((await row(x)).votes[bom.id]).toMatchObject({ silentMs: 0 });
        x.world.down.add("https://site.test/");
        await x.checkDue(at + 125 * MIN);
        await x.settle();
        expect(await view()).toMatchObject({ state: "up", undecided: true });
        expect(await x.rows(incidents)).toEqual([]);
    });

    it("end after 20 minutes under all when two weak locations answer in turn", async () => {
        const { x, fra, bom, view } = await voting({ locationRule: "all", timeoutMs: 1000 });
        x.world.down.add("https://site.test/");
        const begin = Date.now() + 2 * MIN;
        await x.db.update(locations).set({ lastSeenAt: begin + 60 * MIN });
        for (let min = 0; min <= 20; min++) {
            expect((await view()).state).toBe("up");
            await x.checkDue(begin + min * MIN);
            await (min % 2 ? fra : bom).answer(false);
            await x.db.update(locations).set({ lastSeenAt: begin + 60 * MIN });
            await x.sweep(begin + min * MIN + 30_000);
        }
        expect(await view()).toMatchObject({ state: "down", undecided: false });
    });

    it("leave one open round per monitor, however slow a location is", async () => {
        const { x, bom } = await voting();
        const at = Date.now() + MIN;
        await x.db.update(locations).set({ lastSeenAt: at });
        for (let s = 0; s < 15; s += 5) await x.checkDue(at + s * 1000);
        const waiting = ((await x.rows(locationChecks)) as any[]).filter((r) => !r.reportedAt);
        expect(waiting).toHaveLength(2);
        expect((await bom.call()).jobs).toHaveLength(1);
        expect((await bom.call()).jobs).toHaveLength(0);
    });
});

/** As if the owners and the channels had been told so much earlier. */
const aged = (x: Opened, ms: number) =>
    x.db.execute(
        sql`update monitors set broken_told = (select coalesce(jsonb_object_agg(key, value::bigint - ${ms}::bigint), '{}') from jsonb_each_text(broken_told))`,
    );

suite("a check that a location says it broke", () => {
    const setup = async (fields: Record<string, unknown> = {}) => {
        const box = mailbox();
        const made = await start({ mailer: box.layer });
        const { x, fra, bom } = made;
        const m = await made.add({ locationIds: [fra.id, bom.id], intervalSec: 86_400, ...fields });
        const crash = async (l: typeof fra) => {
            const { jobs } = await l.call();
            const broken = jobs.map((j) => j.lease);
            await expectStatus(await l.sync([], { slots: 0, broken }), 200);
            return broken;
        };
        const row = async () =>
            (await x.db.select().from(monitors).where(eq(monitors.id, m.id)))[0];
        /** As if the wait after a round that nobody answered were over. */
        const again = async () => {
            await x.db.update(monitors).set({ roundDeadline: Date.now() - 301_000 });
            await x.checkDue();
        };
        /** A round that was up everywhere, a day ago, and the next one opened. */
        const answered = async () => {
            await x.checkDue();
            await fra.answer(true);
            await bom.answer(true);
            await x.db.update(monitors).set({ lastCheckedAt: Date.now() - 86_400_000 });
            await x.checkDue();
        };
        const told = async () => {
            await x.sweep();
            await x.settle();
            return box.mail.splice(0);
        };
        return { ...made, m, crash, row, again, answered, told };
    };

    it("is on the monitor with the place and the time, is no vote, and goes with its next answer", async () => {
        const { x, a, fra, bom, view, crash, answered, row, told } = await setup({
            locationRule: "any",
        });
        await answered();
        const opened = (await row()).roundAt;
        await crash(fra);
        expect((await view()).broken).toEqual([{ id: fra.id, name: "Frankfurt", at: opened }]);
        await bom.answer(true);
        // Every place that was asked has spoken, so nothing waits for the deadline.
        expect((await row()).roundAt).toBeNull();
        expect(await view()).toMatchObject({ state: "up", failures: 0, unchecked: false });
        expect(await x.rows(incidents)).toEqual([]);
        expect(await told()).toEqual([]);
        const key = await a.call("/api/auth/api-key/create", {
            name: "ci",
            organizationId: a.orgId,
        });
        const api = (await (
            await x.send("/api/v1/monitors", "GET", undefined, {
                authorization: `Bearer ${key.key}`,
            })
        ).json()) as any;
        expect(api.monitors[0].broken).toEqual([
            { location: "Frankfurt", at: new Date(opened).toISOString() },
        ]);

        const next = async () => {
            await x.db.update(monitors).set({ lastCheckedAt: 1, undecidedAt: null });
            await x.checkDue();
            await bom.answer(true);
        };
        // Silence is no answer, and leaves it there.
        await next();
        await x.sweep(Date.now() + 30_000);
        expect((await view()).broken).toHaveLength(1);
        await next();
        await fra.answer(true);
        expect((await view()).broken).toEqual([]);
    });

    it("counts for its own open lease only, and once", async () => {
        const { x, fra, bom, crash, row } = await setup();
        await x.checkDue();
        const { jobs } = await fra.call();
        const mine = jobs[0]!.lease;
        await expectStatus(await bom.sync([], { slots: 0, broken: [mine] }), 200);
        expect((await row()).broken).toEqual({});
        await fra.sync([{ lease: mine, ...outcome(true) }], { slots: 0, broken: [mine] });
        expect((await row()).broken).toEqual({});
        await bom.call();
        await x.sweep(Date.now() + 30_000);
        await fra.sync([], { slots: 0, broken: [mine] });
        expect((await row()).broken).toEqual({});
        expect(await crash(bom)).toEqual([]);
        await expectStatus(await fra.sync([], { broken: ["x"] }), 400);
    });

    it("is shown for a worker of 0.2.0 too, which sends it as a failure, without the reason", async () => {
        const { fra, view, answered } = await setup();
        await answered();
        await fra.answer(false, { status: null, error: "the check broke: boom" });
        const seen = await view();
        expect(seen.broken).toMatchObject([{ name: "Frankfurt" }]);
        expect(JSON.stringify(seen)).not.toContain("boom");
    });

    it("answers Check now at once when it broke everywhere", async () => {
        const { a, m, fra, bom, crash, answered, x } = await setup();
        await answered();
        await x.sweep(Date.now() + 30_000);
        const asked = a.raw("/api/uptime/check", { id: m.id });
        const got = new Set<string>();
        for (let i = 0; i < 200 && got.size < 2; i++)
            for (const l of [fra, bom]) if ((await crash(l)).length > 0) got.add(l.id);
        const response = await asked;
        expect(response.status).toBe(400);
        expect(await response.text()).toContain("The check broke");
    });

    it("is told to the owners once when it broke everywhere for three tries, and again after an answer in between", async () => {
        const { x, a, fra, bom, view, crash, again, answered, told } = await setup();
        await x.db.update(user).set({ email: "owner@example.com" }).where(eq(user.id, a.id));
        const both = async () => {
            await crash(fra);
            await crash(bom);
        };
        await answered();
        for (let i = 0; i < 3; i++) {
            expect((await view()).unchecked).toBe(false);
            expect(await told()).toEqual([]);
            if (i > 0) await again();
            await both();
        }
        expect(await view()).toMatchObject({ state: "up", unchecked: true });
        const [mail, ...more] = await told();
        expect(more).toEqual([]);
        expect(mail).toMatchObject({ to: "owner@example.com", subject: "[NOT CHECKED] site" });
        expect(mail!.text).toContain("the check itself broke at Frankfurt and Mumbai");
        await again();
        await both();
        expect(await told()).toEqual([]);

        await again();
        await fra.answer(true);
        await bom.answer(true);
        expect(await view()).toMatchObject({ unchecked: false, broken: [] });
        await x.db.update(monitors).set({
            lastCheckedAt: Date.now() - 1_200_000,
            brokenTold: { owners: Date.now() - 1_800_000 },
        });
        for (let i = 0; i < 3; i++) {
            await again();
            await both();
        }
        expect(await view()).toMatchObject({ unchecked: true });
        // Within the hour of the last message, it waits.
        expect(await told()).toEqual([]);
        await x.db.update(monitors).set({ brokenTold: { owners: Date.now() - 3_700_000 } });
        expect(await told()).toHaveLength(1);
        expect(await told()).toEqual([]);
    });

    it("is one message for all monitors, to the channel of the location when it has one", async () => {
        const { x, a, fra, bom, crash, again, add, told } = await setup();
        const channel = await a.call("/api/uptime/channel", {
            name: "ops",
            kind: "webhook",
            config: { url: "https://hooks.test/ops" },
        });
        await a.call("/api/uptime/save-location", {
            id: fra.id,
            name: "Frankfurt",
            channelId: channel.id,
        });
        await add({ name: "shop", locationIds: [fra.id, bom.id] });
        await x.db.update(monitors).set({ createdAt: 1 });
        await x.checkDue();
        for (let i = 0; i < 3; i++) {
            if (i > 0) await again();
            await crash(fra);
            await crash(bom);
        }
        expect((await told()).map((mail) => mail.subject)).toEqual(["[NOT CHECKED] 2 monitors"]);
        expect(x.notifier.sent.map((s) => [s.target, s.notice.event])).toEqual([
            ["https://hooks.test/ops", "location.broken"],
        ]);
        // With the channel gone the owners are told for both, and once.
        await x.db.delete(channels).where(eq(channels.id, channel.id));
        await x.db.update(monitors).set({ brokenTold: {} });
        expect(await told()).toHaveLength(1);
        expect(x.notifier.sent[0]!.notice.text).toMatch(
            /Nothing checks (site and shop|shop and site) now/,
        );
    });

    it("names no location that crashed before the last answer and is only silent since", async () => {
        const { x, fra, bom, crash, again, answered, told } = await setup();
        await answered();
        const heard = Date.now() - 86_400_000;
        await x.db.update(monitors).set({ broken: { [fra.id]: heard - 60_000 } });
        for (let i = 0; i < 3; i++) {
            if (i > 0) await again();
            await crash(bom);
            await x.db.update(monitors).set({ roundDeadline: 1 });
            await x.sweep();
        }
        const [mail] = await told();
        expect(mail!.text).toContain("broke at Mumbai,");
    });

    it("is not told of a monitor that is only silent, but that one shows as not checked after three tries", async () => {
        const { x, view, again, answered, told } = await setup();
        await answered();
        for (let i = 0; i < 3; i++) {
            expect((await view()).unchecked).toBe(false);
            if (i > 0) await again();
            await x.db.update(monitors).set({ roundDeadline: 1 });
            await x.sweep();
        }
        expect(await view()).toMatchObject({ state: "up", unchecked: true, broken: [] });
        expect(await told()).toEqual([]);
    });

    it("opens an alert of its own in a pager for each notice, which a person has to close", () => {
        const who = { id: "l1", name: "Frankfurt" };
        const notices = [
            brokenNotice(who, ["shop"], ["Frankfurt"], 1, true),
            brokenNotice(who, ["shop"], ["Frankfurt"], 1, true),
            brokenNotice(who, ["bank"], ["Frankfurt"], 2, true),
        ];
        const duty = { kind: "pagerduty" as const, config: { routingKey: "k" } };
        const genie = { kind: "opsgenie" as const, config: { apiKey: "k" } };
        const bodies = (to: typeof duty | typeof genie) =>
            notices.map((notice) => JSON.parse(outgoing(to, notice)[0]!.body));
        const keys = [1, 1, 2].map((at) => `uptime-kit:location:l1:broken:${at}`);
        expect(bodies(duty).map((b) => [b.event_action, b.dedup_key])).toEqual(
            keys.map((key) => ["trigger", key]),
        );
        expect(bodies(genie).map((b) => b.alias)).toEqual(keys);
        expect(bodies(duty)[0].payload.summary).toContain("Close this alert by hand");
        expect(brokenNotice(who, ["shop"], ["Frankfurt"], 1).text).not.toContain("by hand");
    });

    it("is told once for as long as nobody answers, however long that is", async () => {
        const { x, fra, bom, crash, again, answered, told } = await setup();
        await answered();
        const round = async () => {
            await again();
            await crash(fra);
            await crash(bom);
        };
        await crash(fra);
        await crash(bom);
        for (let i = 0; i < 2; i++) await round();
        expect(await told()).toHaveLength(1);
        await aged(x, 7_200_000);
        await round();
        expect(await told()).toEqual([]);
    });

    it("is told once when two sweeps overlap", async () => {
        const { x, a, fra, bom, m, crash, again, answered, told } = await setup();
        await answered();
        for (let i = 0; i < 3; i++) {
            if (i > 0) await again();
            await crash(fra);
            await crash(bom);
        }
        // Held here, both sweeps have seen the monitor before either can mark it.
        const held = postgres(TEST_DATABASE_URL!, { max: 1 });
        const [gate, locked] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
        const lock = held.begin(async (tx) => {
            await tx`select 1 from organization where id = ${a.orgId} for update`;
            await tx`select 1 from monitors where id = ${m.id} for update`;
            locked.resolve();
            await gate.promise;
        });
        await locked.promise;
        const both = [x.sweep(), x.sweep()];
        await Bun.sleep(300);
        gate.resolve();
        await lock;
        await Promise.all(both);
        await held.end();
        expect(await told()).toHaveLength(1);
    });

    it("waits an hour for each channel by itself", async () => {
        const { x, a, fra, bom, m, crash, again, add, answered, told } = await setup({
            name: "shop",
        });
        const channel = await a.call("/api/uptime/channel", {
            name: "ops",
            kind: "webhook",
            config: { url: "https://hooks.test/ops" },
        });
        await a.call("/api/uptime/save-location", {
            id: fra.id,
            name: "Frankfurt",
            channelId: channel.id,
        });
        await crudOf(a, "monitor").update(m.id, { locationIds: [fra.id] });
        await answered();
        for (let i = 0; i < 3; i++) {
            if (i > 0) await again();
            await crash(fra);
        }
        expect(await told()).toEqual([]);
        expect(x.notifier.sent).toHaveLength(1);
        // Mumbai mails the owners, who have heard nothing yet. The channel has, so it waits.
        await add({ name: "bank", locationIds: [fra.id, bom.id], intervalSec: 86_400 });
        await x.db.update(monitors).set({ createdAt: 1 });
        await x.checkDue();
        for (let i = 0; i < 3; i++) {
            if (i > 0) await again();
            await crash(fra);
            await crash(bom);
        }
        expect((await told()).map((mail) => mail.subject)).toEqual(["[NOT CHECKED] bank"]);
        expect(x.notifier.sent).toHaveLength(1);
        await aged(x, 7_200_000);
        expect(await told()).toEqual([]);
        expect(x.notifier.sent.map((s) => s.notice.title)).toEqual([
            "[NOT CHECKED] shop",
            "[NOT CHECKED] bank",
        ]);
    });

    it("is told to a channel that is chosen later, which has not heard of it", async () => {
        const { x, a, fra, bom, crash, again, answered, told } = await setup();
        await answered();
        for (let i = 0; i < 3; i++) {
            if (i > 0) await again();
            await crash(fra);
            await crash(bom);
        }
        expect(await told()).toHaveLength(1);
        const channel = await a.call("/api/uptime/channel", {
            name: "ops",
            kind: "webhook",
            config: { url: "https://hooks.test/ops" },
        });
        for (const l of [fra, bom])
            await a.call("/api/uptime/save-location", {
                id: l.id,
                name: "node",
                channelId: channel.id,
            });
        for (let i = 0; i < 2; i++) expect(await told()).toEqual([]);
        expect(x.notifier.sent.map((s) => s.notice.event)).toEqual(["location.broken"]);
    });

    it("counts the tries from the start after an answer, a change of the locations and a removal", async () => {
        const { x, a, m, fra, bom, view, again, answered } = await setup();
        const lost = async () => (await view()).unchecked;
        const silent = async (times: number) => {
            for (let i = 0; i < times; i++) {
                await again();
                await x.db.update(monitors).set({ roundDeadline: 1 });
                await x.sweep();
            }
        };
        const past = () => x.db.update(monitors).set({ lastCheckedAt: Date.now() - 86_400_000 });
        await answered();
        await x.db.update(monitors).set({ roundDeadline: 1 });
        await x.sweep();
        await silent(1);
        await again();
        await fra.answer(true);
        await bom.answer(true);
        await past();
        await silent(2);
        expect(await lost()).toBe(false);
        await silent(1);
        expect(await lost()).toBe(true);
        await crudOf(a, "monitor").update(m.id, { locationIds: [fra.id] });
        expect(await lost()).toBe(false);
        await crudOf(a, "monitor").update(m.id, { locationIds: [fra.id, bom.id] });
        await silent(3);
        expect(await lost()).toBe(true);
        await a.call("/api/uptime/remove-location", { id: bom.id });
        expect(await lost()).toBe(false);
    });

    it("does not call a monitor unchecked within 3 minutes of its last answer", async () => {
        const { x, view, told, fra, crash } = await setup({ intervalSec: 20 });
        await x.checkDue();
        await crash(fra);
        const at = async (ms: number) => {
            await x.db.update(monitors).set({ unanswered: 3, lastCheckedAt: Date.now() - ms });
            return (await view()).unchecked;
        };
        expect(await at(170_000)).toBe(false);
        expect(await told()).toEqual([]);
        expect(await at(190_000)).toBe(true);
    });

    it("comes too late after the deadline of its round, also before a sweep closes it", async () => {
        const { x, fra, crash, row } = await setup();
        await x.checkDue();
        const { jobs } = await fra.call();
        await x.db.update(monitors).set({ roundDeadline: Date.now() - 1 });
        await fra.sync([], { slots: 0, broken: jobs.map((j) => j.lease) });
        expect((await row()).broken).toEqual({});
        expect(await crash(fra)).toEqual([]);
    });

    it("is forgotten when the location is taken off the monitor", async () => {
        const { a, m, fra, bom, view, crash, answered } = await setup();
        await answered();
        await crash(fra);
        const choose = (locationIds: string[]) =>
            crudOf(a, "monitor").update(m.id, { locationIds });
        await crudOf(a, "monitor").update(m.id, { name: "renamed" });
        expect((await view()).broken).toHaveLength(1);
        await choose([bom.id]);
        await choose([fra.id, bom.id]);
        expect((await view()).broken).toEqual([]);
    });
});

suite("a location that stops calling", () => {
    it("is told to the owners once, by mail, and again only after it came back", async () => {
        const box = mailbox();
        const { x, a, fra } = await start({ mailer: box.layer });
        await x.db.update(user).set({ email: "owner@example.com" }).where(eq(user.id, a.id));
        await x.sweep();
        await x.settle();
        expect(box.mail).toEqual([]);
        await x.sweep(later());
        await x.sweep(later());
        await x.settle();
        expect(box.mail.map((m) => [m.to, m.subject]).sort()).toEqual([
            ["owner@example.com", "[OFFLINE] Frankfurt"],
            ["owner@example.com", "[OFFLINE] Mumbai"],
        ]);
        const status = async () =>
            (await a.call("/api/uptime/locations")).items.find((l: any) => l.id === fra.id).status;
        expect(await status()).toBe("offline");
        await fra.call();
        expect(await status()).toBe("online");
        box.mail.length = 0;
        await x.sweep(later());
        await x.settle();
        expect(box.mail.map((m) => m.subject)).toEqual(["[OFFLINE] Frankfurt"]);
    });

    it("tries an owner's address that is refused for good only once, also when another owner's fails for now", async () => {
        const tries: string[] = [];
        const { x, a, bom } = await start({
            mailer: Layer.succeed(Mailer, {
                send: ({ to }) =>
                    Effect.suspend(() => {
                        const permanent = to === "gone@example.com";
                        const again = tries.includes(to);
                        tries.push(to);
                        return again && !permanent
                            ? Effect.void
                            : Effect.fail(new NotifyFailed({ reason: "refused", permanent }));
                    }),
            }),
        });
        await x.db.delete(locations).where(eq(locations.id, bom.id));
        await x.db.update(user).set({ email: "gone@example.com" }).where(eq(user.id, a.id));
        const other = await x.signUp("busy@example.com");
        await x.db
            .update(member)
            .set({ organizationId: a.orgId })
            .where(eq(member.userId, other.id));
        await x.sweep(later());
        await x.settle();
        expect(tries.sort()).toEqual(["busy@example.com", "busy@example.com", "gone@example.com"]);
    });

    it("tells each Apprise URL of its channel once, also when another one fails", async () => {
        // A real backoff: with the tests' 1 ms, one drain can use up every attempt.
        const { x, a, fra, bom } = await start({ dispatch: { timer: false } });
        const channel = await a.call("/api/uptime/channel", {
            name: "ops",
            kind: "apprise",
            config: { server: "https://apprise.test", urls: "json://good\njson://bad" },
        });
        await a.call("/api/uptime/save-location", {
            id: fra.id,
            name: "Frankfurt",
            channelId: channel.id,
        });
        await x.db.delete(locations).where(eq(locations.id, bom.id));
        x.notifier.failing.add("json://bad");
        await x.sweep(later());
        await x.app.events!.drain();
        expect(x.notifier.sent.map((s) => s.target)).toEqual(["json://good"]);
        x.notifier.failing.clear();
        try {
            setSystemTime(new Date(Date.now() + 60_000));
            await x.settle();
        } finally {
            setSystemTime();
        }
        expect(x.notifier.sent.map((s) => s.target)).toEqual(["json://good", "json://bad"]);
    });

    it("leaves a notice that was given up or refused for good on its channel, with the location", async () => {
        for (const permanent of [false, true]) {
            let tries = 0;
            const { x, a, fra, bom } = await start({
                notifier: Layer.succeed(Notifier, {
                    send: () =>
                        Effect.suspend(() => {
                            tries++;
                            return Effect.fail(new NotifyFailed({ reason: "refused", permanent }));
                        }),
                }),
            });
            const channel = await a.call("/api/uptime/channel", {
                name: "ops",
                kind: "webhook",
                config: { url: "https://hooks.test/ops" },
            });
            await a.call("/api/uptime/save-location", {
                id: fra.id,
                name: "Frankfurt",
                channelId: channel.id,
            });
            await x.db.delete(locations).where(eq(locations.id, bom.id));
            await x.sweep(later());
            await x.settle();
            // One that is not refused for good is tried for an hour.
            if (permanent) expect(tries).toBe(1);
            else expect(tries).toBeGreaterThan(8);
            const [row] = await crudOf(a, "channel").list();
            expect(row.lastFailure).toMatchObject({
                reason: permanent ? "refused" : "refused, for an hour",
                monitor: null,
                location: { id: fra.id, name: "Frankfurt" },
            });
        }
    });

    /** One location without a channel, whose owners' mail goes as `answer` says. */
    const mailing = async (
        answer: (to: string, tries: number) => NotifyFailed | null | Promise<NotifyFailed | null>,
        options: Parameters<typeof start>[0] = {},
    ) => {
        const box = { answer, tries: 0 };
        const { x, a, fra, bom } = await start({
            mailer: Layer.succeed(Mailer, {
                send: ({ to }) =>
                    Effect.flatMap(
                        Effect.promise(async () => box.answer(to, ++box.tries)),
                        (failed) => (failed ? Effect.fail(failed) : Effect.void),
                    ),
            }),
            ...options,
        });
        await x.db.delete(locations).where(eq(locations.id, bom.id));
        const failure = async () =>
            (await a.call("/api/uptime/locations")).items.find((l: any) => l.id === fra.id)
                .lastFailure;
        const silence = async () => {
            await fra.call();
            await x.sweep(later());
            await x.settle();
        };
        return { x, a, fra, box, failure, silence };
    };
    const no = (permanent = false, reason = "refused") => new NotifyFailed({ reason, permanent });

    it("keeps the mail that the owners did not get, until one gets through", async () => {
        for (const permanent of [false, true]) {
            const { x, a, fra, box, failure, silence } = await mailing(() => no(permanent));
            const before = Date.now();
            await silence();
            expect(box.tries).toBe(permanent ? 1 : 8);
            const kept = await failure();
            expect(kept).toMatchObject({
                reason: "refused",
                monitor: null,
                location: { id: fra.id, name: "Frankfurt" },
            });
            expect(kept.at).toBeGreaterThanOrEqual(before);
            const key = await a.call("/api/auth/api-key/create", {
                name: "ci",
                organizationId: a.orgId,
            });
            const api = (await (
                await x.send("/api/v1/locations", "GET", undefined, {
                    authorization: `Bearer ${key.key}`,
                })
            ).json()) as any;
            expect(api.locations.map((l: any) => l.lastFailure)).toEqual([
                null,
                { ...kept, at: new Date(kept.at).toISOString() },
            ]);
            box.answer = () => null;
            await silence();
            expect(await failure()).toBeNull();
        }
    });

    it("shows no failure for a hiccup that a retry repaired", async () => {
        const { box, failure, silence } = await mailing((_, tries) => (tries < 8 ? no() : null));
        await silence();
        expect(box.tries).toBe(8);
        expect(await failure()).toBeNull();
    });

    it("keeps the refusal of one owner though another one gets the mail on a later try", async () => {
        const { x, a, box, failure, silence } = await mailing((to, tries) =>
            to === a.email ? no(true, "gone") : tries < 3 ? no() : null,
        );
        const other = await x.signUp("busy@example.com");
        await x.db
            .update(member)
            .set({ organizationId: a.orgId })
            .where(eq(member.userId, other.id));
        await silence();
        expect(box.tries).toBe(3);
        expect(await failure()).toMatchObject({ reason: "gone", partly: true });
        expect(JSON.stringify(await failure())).not.toContain("@");
    });

    it("keeps a final refusal at once, in case the mail to the next owner hangs", async () => {
        const { x, a, fra, box, failure } = await mailing(
            (_, tries) => (tries === 1 ? no(true) : new Promise(() => {})),
            {
                dispatch: { timer: false, maxBackoffMs: 1, claimTimeoutMs: 1500 },
            },
        );
        const other = await x.signUp("busy@example.com");
        await x.db
            .update(member)
            .set({ organizationId: a.orgId })
            .where(eq(member.userId, other.id));
        await fra.call();
        await x.sweep(later());
        const drained = x.app.events!.drain();
        for (let i = 0; i < 100 && box.tries < 2; i++) await Bun.sleep(10);
        expect(box.tries).toBe(2);
        expect(await failure()).toMatchObject({ reason: "refused" });
        // The try is cut off. The next one leaves the first owner out and reaches the other.
        box.answer = () => null;
        await drained;
        await x.settle();
        expect(box.tries).toBe(3);
        expect(await failure()).toMatchObject({ reason: "refused", partly: true });
    });

    it("says nothing about the mail when a channel was chosen while it was on its way", async () => {
        const { x, a, fra, box, failure, silence } = await mailing(() => no());
        const channel = await a.call("/api/uptime/channel", {
            name: "ops",
            kind: "webhook",
            config: { url: "https://hooks.test/ops" },
        });
        box.answer = async () => {
            await x.db
                .update(locations)
                .set({ channelId: channel.id })
                .where(eq(locations.id, fra.id));
            return no(true);
        };
        await silence();
        expect(box.tries).toBe(1);
        expect(await failure()).toBeNull();
    });

    it("says of a test mail that only some owners got it", async () => {
        const { x, a, fra, failure, silence } = await mailing((to) =>
            to === a.email ? no(true) : null,
        );
        await silence();
        expect((await failure()).partly).toBeUndefined();
        const other = await x.signUp("busy@example.com");
        await x.db
            .update(member)
            .set({ organizationId: a.orgId })
            .where(eq(member.userId, other.id));
        expect(await a.call("/api/uptime/test-location-mail", { id: fra.id })).toEqual({
            ok: false,
            error: "refused",
            partly: true,
        });
        expect(await failure()).not.toBeNull();
    });

    it("drops the failure when a channel is chosen, and not when the name is saved", async () => {
        const { x, a, fra, failure, silence } = await mailing(() => no(true));
        await silence();
        const setChannel = (channelId: string) =>
            x.db.update(locations).set({ channelId }).where(eq(locations.id, fra.id));
        const save = (channelId: string | null) =>
            a.call("/api/uptime/save-location", { id: fra.id, name: "Main", channelId });
        await save(null);
        expect(await failure()).toMatchObject({ reason: "refused" });
        // The channel it had was deleted: the owners were told, and still are.
        await setChannel("deleted");
        await save(null);
        expect(await failure()).toMatchObject({ reason: "refused" });
        const channel = await a.call("/api/uptime/channel", {
            name: "ops",
            kind: "webhook",
            config: { url: "https://hooks.test/ops" },
        });
        await save(channel.id);
        expect(await failure()).toBeNull();
    });

    it("is cleared by a test mail that every owner's server takes, sent by an owner or admin of the team", async () => {
        const { x, a, fra, box, failure, silence } = await mailing(() => no(true));
        await silence();
        const test = () => a.raw("/api/uptime/test-location-mail", { id: fra.id });
        expect(await (await test()).json()).toMatchObject({ ok: false, error: "refused" });
        expect(await failure()).not.toBeNull();
        const stranger = await x.signUp("stranger@example.com");
        await expectStatus(
            await stranger.raw("/api/uptime/test-location-mail", { id: fra.id }),
            404,
        );
        box.answer = () => null;
        expect(await (await test()).json()).toMatchObject({ ok: true, error: null });
        expect(await failure()).toBeNull();
        await x.db.update(member).set({ role: "member" }).where(eq(member.userId, a.id));
        await expectStatus(await test(), 403);
    });

    it("takes no mail for sent when there is no mail server, and says so on the location", async () => {
        const { x, a, fra } = await start();
        await x.sweep(later());
        await x.settle();
        const [row] = await x.db.select().from(locations).where(eq(locations.id, fra.id));
        expect(row.offlineSince).not.toBeNull();
        expect(row.lastFailure).toMatchObject({
            reason: "no mail server is set up",
            location: { id: fra.id, name: "Frankfurt" },
        });
        expect(row.lastFailure.partly).toBeUndefined();
        expect(await a.call("/api/uptime/test-location-mail", { id: fra.id })).toMatchObject({
            ok: false,
            error: "no mail server is set up",
        });
    });

    it("says in the notice that monitors wait for it for up to 10 minutes", () => {
        const { text } = offlineNotice({ id: "l1", name: "Frankfurt" }, 0, false, 60_000);
        expect(text).toContain("wait for its answer for up to 10 minutes");
    });

    it("tells its channel instead when one is set", async () => {
        const box = mailbox();
        const { x, a, fra, bom } = await start({ mailer: box.layer });
        const channel = await a.call("/api/uptime/channel", {
            name: "ops",
            kind: "webhook",
            config: { url: "https://hooks.test/ops" },
        });
        for (const l of [fra, bom])
            await a.call("/api/uptime/save-location", {
                id: l.id,
                name: "node",
                channelId: channel.id,
            });
        await x.sweep(later());
        await x.settle();
        expect(x.notifier.sent.map((s) => s.notice.event)).toEqual([
            "location.offline",
            "location.offline",
        ]);
        expect(box.mail).toEqual([]);
        // Only a pager, which holds an alert open, hears that it is back.
        await fra.call();
        await x.settle();
        expect(x.notifier.sent).toHaveLength(2);
    });

    it("names the location in a webhook's own template", () => {
        const [sent] = outgoing(
            {
                kind: "webhook",
                config: {
                    url: "https://hooks.test/x",
                    bodyTemplate: '{"text":"{{monitor.name}} is {{status}}"}',
                },
            },
            offlineNotice({ id: "l1", name: "Frankfurt" }, 0, false, 60_000),
        );
        expect(sent!.body).toBe('{"text":"Frankfurt is offline"}');
    });

    it("opens and resolves one alert in a pager, per location", () => {
        const channel = { kind: "pagerduty" as const, config: { routingKey: "k" } };
        const who = { id: "l1", name: "Frankfurt" };
        const bodies = [offlineNotice(who, 0, false, 60_000), onlineNotice(who, 90_000)].flatMap(
            (n) => outgoing(channel, n).map((o) => JSON.parse(o.body)),
        );
        expect(bodies.map((b) => [b.event_action, b.dedup_key])).toEqual([
            ["trigger", "uptime-kit:location:l1"],
            ["resolve", "uptime-kit:location:l1"],
        ]);
    });

    it("does not vote, and with none left the monitor keeps its state and says nothing checks it", async () => {
        const { x, a, fra, bom, add, view } = await start();
        const m = await add({ locationIds: undefined });
        await crudOf(a, "monitor").update(m.id, { locationIds: [fra.id, bom.id] });
        await x.checkDue();
        await fra.answer(true);
        await bom.answer(true);
        expect((await view()).state).toBe("up");
        const page = await a.call("/api/uptime/status-page", {
            slug: "shop",
            title: "Shop",
            groups: [{ name: "All", monitorIds: [m.id] }],
        });
        const badge = await a.call("/api/uptime/set-monitor-badges", { id: m.id, enabled: true });

        await x.sweep(later());
        await x.db
            .update(locations)
            .set({ offlineSince: Date.now() })
            .where(eq(locations.orgId, a.orgId));
        await x.checkDue(Date.now() + 100_000);
        expect(await x.rows(checks)).toHaveLength(1);
        expect(await view()).toMatchObject({ state: "up", unchecked: true });
        const publicly = await x.send(`/api/uptime/public-status?slug=shop`, "GET");
        const shown = (await publicly.json()) as any;
        expect(page.id).toBeDefined();
        expect(shown.overall).toBe("unchecked");
        expect(shown.groups[0].monitors[0].state).toBe("unchecked");
        const svg = await (await x.send(`/badge/${badge.token}/status.svg`, "GET")).text();
        expect(svg).toContain("not checked");
        await expectStatus(await a.raw("/api/uptime/check", { id: m.id }), 400);
        const key = await a.call("/api/auth/api-key/create", {
            name: "ci",
            organizationId: a.orgId,
        });
        const auth = { authorization: `Bearer ${key.key}` };
        const api = (await (
            await x.send("/api/v1/monitors", "GET", undefined, auth)
        ).json()) as any;
        expect(api.monitors[0]).toMatchObject({ state: "up", checked: false });
        const places = await (await x.send("/api/v1/locations", "GET", undefined, auth)).text();
        expect(places).toContain("Frankfurt");
        expect(places).not.toContain("wbw_");
    });
});

suite("a removed location", () => {
    it("stays on no monitor that was saved at the same moment", async () => {
        const { x, a, bom } = await start();
        const m = await x.addMonitor(a);
        for (let i = 0; i < 8; i++) {
            const gone = await location(x, a, `l${i}`);
            const [saved] = await Promise.all([
                crudOf(a, "monitor").update(m.id, { locationIds: [bom.id, gone.id] }),
                a.call("/api/uptime/remove-location", { id: gone.id }),
            ]);
            expect([200, 400]).toContain(saved.status);
            const [row] = (await x.rows(monitors)) as any[];
            expect(row.locationIds).not.toContain(gone.id);
        }
    });

    it("is refused at once, and its monitors are checked from the server again", async () => {
        const { x, a, fra, bom, add, view } = await start();
        await add({ locationIds: [fra.id] });
        await x.checkDue();
        await a.call("/api/uptime/remove-location", { id: fra.id });
        await expectStatus(await fra.sync(), 401);
        await expectStatus(await x.send("/api/worker/sync", "POST", { protocol: PROTOCOL }), 401);
        expect(await view()).toMatchObject({ locationIds: [], unchecked: false });
        expect(await x.rows(locationChecks)).toEqual([]);
        await x.checkDue(Date.now() + 100_000);
        expect(await x.rows(checks)).toMatchObject([{ ok: true }]);
        await bom.call();
        const m = (await view()).id;
        await crudOf(a, "monitor").update(m, { locationIds: ["server", bom.id] });
        await a.call("/api/uptime/remove-location", { id: bom.id });
        const { key } = await a.call("/api/auth/api-key/create", {
            name: "ci",
            organizationId: a.orgId,
        });
        const api = await x.send("/api/v1/monitors", "GET", undefined, {
            authorization: `Bearer ${key}`,
        });
        expect(((await api.json()) as any).monitors[0]).not.toHaveProperty("locationIds");
    });
});

suite("a worker of another version", () => {
    it("is told to upgrade, gets no work, and shows as needing one", async () => {
        const { x, a, fra, add } = await start();
        await add();
        for (const odd of [1.5, 1e10, "1", null])
            await expectStatus(await fra.sync([], { protocol: odd }), 426);
        const response = await fra.sync([], { protocol: PROTOCOL + 1 });
        await expectStatus(response, 426);
        expect((await response.json()) as any).toMatchObject({
            message: expect.stringContaining("Upgrade"),
        });
        const { items } = await a.call("/api/uptime/locations");
        expect(items.find((l: any) => l.id === fra.id).status).toBe("upgrade");
        await x.checkDue();
        expect(((await x.rows(locationChecks)) as any[]).map((r) => r.locationId)).not.toContain(
            fra.id,
        );
    });
});

suite("saved headers", () => {
    it("reach the location that checks, and no answer to a person or an agent", async () => {
        const { x, a, fra, add } = await start();
        const m = await add({ headers: [{ name: "Authorization", value: "Bearer s3cret" }] });
        await x.checkDue();
        expect(JSON.stringify(await fra.call())).toContain("s3cret");
        const { key } = await a.call("/api/auth/api-key/create", {
            name: "ci",
            organizationId: a.orgId,
        });
        const auth = { authorization: `Bearer ${key}` };
        const changed = await crudOf(a, "monitor").update(m.id, { locationIds: [fra.id] });
        const answers = [
            await changed.text(),
            await (await crudOf(a, "monitor").get(m.id)).text(),
            JSON.stringify(await crudOf(a, "monitor").list()),
            JSON.stringify(await a.call("/api/uptime/overview")),
            JSON.stringify(await a.call(`/api/uptime/monitor-detail?id=${m.id}`)),
            JSON.stringify(await a.call("/api/uptime/locations")),
            await (await x.send("/api/v1/monitors", "GET", undefined, auth)).text(),
            await (await x.send(`/api/v1/monitors/${m.id}`, "GET", undefined, auth)).text(),
            await (await x.send("/api/v1/locations", "GET", undefined, auth)).text(),
        ];
        for (const text of answers) expect(text).not.toContain("s3cret");
    });
});

suite("private addresses", () => {
    it("may be named on a monitor the server never connects to, and on no other", async () => {
        const net = fakeNet({}, (address) => !isRefusedAddress(address));
        const { a, fra } = await start({ net });
        const make = (locationIds: string[]) =>
            a.raw("/api/uptime/monitor", {
                name: "router",
                url: "http://192.168.1.1/",
                locationIds,
            });
        await expectStatus(await make([]), 400);
        await expectStatus(await make(["server", fra.id]), 400);
        await expectStatus(await make([fra.id]), 200);
    });

    it("may not be saved while the monitor's last location is being removed", async () => {
        const net = fakeNet({ "nas.test": ["93.184.216.34"] }, () => true);
        const { x, a, fra } = await start({ net });
        const m = await x.addMonitor(a, { locationIds: [fra.id] });
        const resolve = net.resolve;
        // The lookup is the slow part of a save, so the location goes meanwhile.
        net.resolve = async (host) => {
            net.resolve = resolve;
            await a.call("/api/uptime/remove-location", { id: fra.id });
            return resolve(host);
        };
        await expectStatus(
            await crudOf(a, "monitor").update(m.id, { url: "https://nas.test/" }),
            400,
        );
        const [row] = (await x.rows(monitors)) as any[];
        expect(row).toMatchObject({ url: "https://site.test/", locationIds: [] });
    });

    it("pauses such a monitor when its last location goes, and does not call it down", async () => {
        const net = fakeNet({}, (address) => !isRefusedAddress(address));
        const { x, a, fra } = await start({ net });
        await x.addMonitor(a, { name: "a", url: "http://192.168.1.1/", locationIds: [fra.id] });
        await x.addMonitor(a, { name: "b", url: "http://93.184.216.34/", locationIds: [fra.id] });
        await a.call("/api/uptime/remove-location", { id: fra.id });
        const { monitors: list } = await a.call("/api/uptime/overview");
        expect(list.map((m: any) => [m.name, m.paused, m.locationIds])).toEqual([
            ["a", true, []],
            ["b", false, []],
        ]);
    });

    it("does not pause a monitor when its last location goes and its name is slow to resolve", async () => {
        const net = fakeNet({ "nas.test": ["93.184.216.34"] }, () => true);
        const { x, a, fra } = await start({ net });
        await x.addMonitor(a, { url: "https://nas.test/", locationIds: [fra.id] });
        net.resolve = () => new Promise(() => {});
        await a.call("/api/uptime/remove-location", { id: fra.id });
        const [row] = (await x.rows(monitors)) as any[];
        expect(row).toMatchObject({ paused: false, locationIds: [] });
    });
});
