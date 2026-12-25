import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import * as Brick from "@brickkit/core";
import { Effect } from "effect";
import { nextAlert, parseMatchers, parseWebhook, reasonOf, matchLabels } from "../src/alertmanager";
import { HOLD_MS, MAX_TRACKED, rematch, storeVerdicts } from "../src/alerts";
import { CALLS_PER_MINUTE } from "../src/endpoints";
import { receiversBlock } from "../web/shared/alertmanager";
import { checks, incidents, monitorAlerts, monitors } from "../src/schema";
import { Checks, Queries } from "../src/services/uptime/context";
import { database } from "../src/services/uptime/uptime.service";
import { describeDatabase } from "./db";
import { crudOf, expectStatus, open, unhurried } from "./helpers";

const HOUR = 3_600_000;

const fixture = (name: string) =>
    Bun.file(`${import.meta.dir}/fixtures/alertmanager/${name}.json`).json() as Promise<any>;

const alert = (
    name: string,
    extra: {
        status?: "firing" | "resolved";
        labels?: Record<string, string>;
        startsAt?: number;
        endsAt?: number;
        summary?: string;
        fingerprint?: string;
    } = {},
) => ({
    status: extra.status ?? "firing",
    labels: { alertname: name, ...extra.labels },
    annotations: extra.summary ? { summary: extra.summary } : {},
    startsAt: new Date(extra.startsAt ?? Date.now() - 60_000).toISOString(),
    endsAt: extra.endsAt ? new Date(extra.endsAt).toISOString() : "0001-01-01T00:00:00Z",
    generatorURL: "http://prometheus:9090/graph",
    fingerprint: extra.fingerprint ?? name,
});
const resolved = (name: string, extra: Parameters<typeof alert>[1] = {}) =>
    alert(name, { status: "resolved", endsAt: Date.now(), ...extra });

const body = (...alerts: ReturnType<typeof alert>[]) => ({
    version: "4",
    groupKey: "{}:{}",
    truncatedAlerts: 0,
    status: alerts.some((a) => a.status === "firing") ? "firing" : "resolved",
    receiver: "wakebird",
    groupLabels: {},
    commonLabels: {},
    commonAnnotations: {},
    externalURL: "http://alertmanager:9093",
    alerts,
});

const RealWorker = globalThis.Worker;
/** A Worker that never answers, as one does on a server too busy to run it in time. */
const stall = () => {
    globalThis.Worker = class {
        postMessage() {}
        terminate() {}
    } as unknown as typeof Worker;
};
afterEach(() => {
    setSystemTime();
    globalThis.Worker = RealWorker;
});

const matched = (matchers: Parameters<typeof matchLabels>[0], sets: Record<string, string>[]) =>
    unhurried(
        () => matchLabels(matchers, sets),
        (answer) => !answer.settled,
    );

describe("matchers", () => {
    const read = (text: string) => parseMatchers(text) as any[];

    it("reads Alertmanager's ways of writing them", () => {
        const two = [
            { name: "severity", op: "=", value: "critical" },
            { name: "service", op: "=~", value: "api|web" },
        ];
        expect(read('severity=critical, service=~"api|web"')).toEqual(two);
        expect(read('{severity="critical",service=~"api|web",}')).toEqual(two);
        expect(read("severity = critical\nservice=~api|web\n")).toEqual(two);
        expect(read('team!="", path!~"/a{1,3},b"')).toEqual([
            { name: "team", op: "!=", value: "" },
            { name: "path", op: "!~", value: "/a{1,3},b" },
        ]);
        expect(read('msg="say \\"hi\\""')[0].value).toBe('say "hi"');
        expect(read("")).toEqual([]);
    });

    it("refuses the regexes Alertmanager takes and this engine would match wrongly, and says why", () => {
        for (const [regex, reason] of [
            ["[[:alpha:]]+", "not a class such as"],
            ["\\pL+", "\\p{L}"],
            ["\\Aapi\\z", "whole value"],
            ["\\Qapi\\E", "without \\Q"],
        ] as const)
            expect(parseMatchers(`a=~"${regex}"`), regex).toContain(reason);
    });

    it("runs Unicode classes, and punctuation escaped as Alertmanager allows", async () => {
        const match = async (regex: string, a: string) =>
            (await matched(read(`a=~"${regex}"`), [{ a }])).matches[0];
        expect(await match("\\p{L}+", "café")).toBe(true);
        expect(await match("\\p{L}+", "42")).toBe(false);
        expect(await match("web\\-1\\:9100", "web-1:9100")).toBe(true);
        expect(await match("[\\-_]+", "-_")).toBe(true);
    });

    it("reads quoted matchers on lines ending the Windows way", () => {
        expect(read('a="x"\r\nb=~"y"\r\n')).toHaveLength(2);
    });

    it("measures a regex's length as written, not as handed to the engine", async () => {
        const written = "web\\-".repeat(70);
        const matchers = read(`a=~"${written}"`);
        expect(matchers).toHaveLength(1);
        expect(await matched(matchers, [{ a: "web-".repeat(70) }])).toEqual({
            matches: [true],
            settled: true,
        });
    });

    it("names the missing comma when a value holds a space, and keeps what Alertmanager takes", () => {
        for (const bad of [
            "severity=critical service=api",
            "severity=critical\tservice=api",
            '{a="x", b=~y z}',
            "alertname=High Error Rate",
        ])
            expect(parseMatchers(bad), bad).toContain("comma");
        for (const good of [
            "severity=critical , service=api",
            "  severity = critical  ",
            'alertname="High Error Rate", msg=~".* error .*"',
            "path=/a=b, alertname=Disk-Full_5.x",
            "a=x\r\nb=y",
        ])
            expect(typeof parseMatchers(good), good).toBe("object");
    });

    it("says what is wrong with bad ones", () => {
        for (const bad of [
            "severity",
            "severity=",
            "service=~",
            "service!=~x",
            "severity==critical",
            "=critical",
            'service=~"(api"',
            'service=~"a)|(?:b"',
            'a="x" b="y"',
            'a="unclosed',
            `a=~"${"x".repeat(500)}"`,
            Array.from({ length: 21 }, (_, i) => `l${i}=v`).join(","),
        ])
            expect(typeof parseMatchers(bad), bad).toBe("string");
    });

    it("matches as Alertmanager does: all of them, regexes anchored, a missing label empty", async () => {
        const sets: Record<string, string>[] = [
            { severity: "critical", service: "api" },
            { severity: "critical", service: "api-gateway" },
            { severity: "warning", service: "web" },
            { severity: "critical" },
        ];
        const match = async (text: string) => (await matched(read(text), sets)).matches;
        expect(await match('severity=critical, service=~"api|web"')).toEqual([
            true,
            false,
            false,
            false,
        ]);
        expect(await match('service!~"api|web"')).toEqual([false, true, false, true]);
        expect(await match('service=""')).toEqual([false, false, false, true]);
        expect(await match("constructor!=x")).toEqual([true, true, true, true]);
        expect(await match('constructor=""')).toEqual([true, true, true, true]);
    });

    it("gives all of a call's regexes one time limit, not one each", async () => {
        stall();
        const many = Array.from({ length: 20 }, (_, i) => `l${i}=~"a"`).join(",");
        const started = performance.now();
        expect(await matchLabels(read(many), [{}])).toEqual({ matches: [true], settled: false });
        expect(performance.now() - started).toBeLessThan(2000);
    });

    it("starts no Worker when there is no alert to test", async () => {
        let workers = 0;
        globalThis.Worker = class {
            constructor() {
                workers++;
            }
            postMessage() {}
            terminate() {}
        } as unknown as typeof Worker;
        await matchLabels(read('a=~"b"'), []);
        expect(workers).toBe(0);
        // It is counted when there is one.
        await matchLabels(read('a=~"b"'), [{ a: "b" }]);
        expect(workers).toBe(1);
    });

    it("stops a regex that would take minutes, and then does not filter on it", async () => {
        const started = Date.now();
        expect(await matchLabels(read('a=~"(x+x+)+y"'), [{ a: "x".repeat(60) }])).toEqual({
            matches: [true],
            settled: false,
        });
        expect(Date.now() - started).toBeLessThan(3000);
    });
});

describe("order of calls", () => {
    const at = (status: "firing" | "resolved", startsAt: number, endsAt: number | null = null) =>
        ({ status, startsAt, endsAt }) as any;
    const firing = { startsAt: 100, endsAt: null, resolvedAt: null, sentEndsAt: null };
    const done = { startsAt: 100, endsAt: 200, resolvedAt: 1_000, sentEndsAt: 200 };

    it("keeps a repeat as it was and takes a resolved", () => {
        expect(nextAlert(firing, at("firing", 100), 500)).toEqual(firing);
        expect(nextAlert(firing, at("resolved", 100, 200), 1_000)).toEqual(done);
        expect(nextAlert(done, at("resolved", 100, 200), 2_000)).toEqual(done);
    });

    const held = { startsAt: 100, endsAt: 200, resolvedAt: null, sentEndsAt: 200 };

    it("holds a firing notice that comes after its resolved one, and opens a later run at once", () => {
        expect(nextAlert(done, at("firing", 100), 2_000)).toEqual(held);
        expect(nextAlert(done, at("firing", 50), 10_000_000)).toEqual(held);
        expect(nextAlert(done, at("firing", 300), 2_000)?.endsAt).toBeNull();
        expect(nextAlert(held, at("firing", 100), 3_000)).toBeNull();
    });

    it("holds a late firing notice from a clock that runs ahead too", () => {
        const ahead = nextAlert(undefined, at("resolved", 5_000, 6_000), 1_000)!;
        expect(nextAlert(ahead, at("firing", 5_000), 2_000)).toMatchObject({
            endsAt: 1_000,
            resolvedAt: null,
        });
        expect(nextAlert(ahead, at("firing", 7_000), 8_000)?.endsAt).toBeNull();
    });

    it("remembers the latest end it was sent, though an older notice comes after it", () => {
        const late = nextAlert(done, at("resolved", 100, 150), 3_000);
        expect(late?.sentEndsAt).toBe(200);
    });

    it("lets a newer resolved cancel a held one, not a repeat of the old", () => {
        expect(nextAlert(held, at("resolved", 100, 200), 3_000)).toBeNull();
        expect(nextAlert(held, at("resolved", 100, 250), 3_000)).toEqual({
            startsAt: 100,
            endsAt: 250,
            resolvedAt: 3_000,
            sentEndsAt: 250,
        });
    });

    it("takes a resolved from a clock that ran ahead, and one that ends where it started", () => {
        const ahead = nextAlert(undefined, at("firing", 3_600_000), 1_000)!;
        expect(ahead.startsAt).toBe(1_000);
        expect(nextAlert(ahead, at("resolved", 3_600_000, 2_000), 2_000)?.endsAt).toBe(2_000);
        expect(nextAlert(firing, at("resolved", 100, 100), 1_000)?.endsAt).toBe(100);
        expect(nextAlert(firing, at("resolved", 100, 5_000_000), 1_000)?.endsAt).toBe(1_000);
    });

    it("does not end a later run with an earlier run's resolved", () => {
        const later = { startsAt: 300, endsAt: null, resolvedAt: null, sentEndsAt: null };
        expect(nextAlert(later, at("resolved", 100, 200), 2_000)).toBeNull();
    });
});

describe("the receivers block", () => {
    const block = (id: string) => receiversBlock(`https://w.test/api/alertmanager/${id}`, id);

    it("names each monitor's receiver its own, so that two fit in one file", () => {
        // What someone does with the second one: only its `- name:` entry, under the key already there.
        const entry = block("bbbbbbbb-2").slice("receivers:\n".length);
        const file = Bun.YAML.parse(block("aaaaaaaa-1") + entry) as {
            receivers: { name: string }[];
        };
        expect(file.receivers.map((r) => r.name)).toEqual([
            "wakebird-aaaaaaaa",
            "wakebird-bbbbbbbb",
        ]);
    });
});

describe("the webhook body", () => {
    it("reads every payload a real Alertmanager sent", async () => {
        for (const name of ["firing", "repeated", "grouped", "mixed", "resolved", "truncated"]) {
            const alerts = parseWebhook(JSON.stringify(await fixture(name)));
            expect(alerts?.length, name).toBeGreaterThan(0);
        }
    });

    it("refuses what is not Alertmanager's version 4", () => {
        const good = body(alert("A"));
        expect(parseWebhook(JSON.stringify(good))).toHaveLength(1);
        for (const bad of [
            "",
            "not json",
            "[]",
            "{}",
            JSON.stringify({ ...good, version: "3" }),
            JSON.stringify({ ...good, alerts: "none" }),
            JSON.stringify({ ...good, alerts: [{ ...alert("A"), fingerprint: undefined }] }),
            JSON.stringify({ ...good, alerts: [{ ...alert("A"), startsAt: "soon" }] }),
            JSON.stringify({ ...good, alerts: [{ ...alert("A"), labels: { a: 1 } }] }),
        ])
            expect(parseWebhook(bad), bad.slice(0, 80)).toBeNull();
    });

    it("keeps the count of the others when names and summaries are long", () => {
        const long = ["A", "B", "C", "D"].map((n) => ({
            name: n.repeat(100),
            summary: "s".repeat(300),
        }));
        const reason = reasonOf(long);
        expect(reason.length).toBeLessThanOrEqual(200);
        expect(reason).toEndWith(" and 2 more");
    });

    it("names the alerts in the reason", () => {
        const named = (...names: string[]) => names.map((name) => ({ name, summary: "" }));
        expect(reasonOf(named("HighErrorRate", "DiskFull", "A", "B", "C", "HighErrorRate"))).toBe(
            "HighErrorRate, DiskFull and 3 more",
        );
        expect(reasonOf(named("A", "B"))).toBe("A and B");
        expect(reasonOf([{ name: "DiskFull", summary: "Disk is 93% full" }])).toBe(
            "DiskFull (Disk is 93% full)",
        );
    });
});

const suite = describeDatabase;

const start = async (extra: Record<string, unknown> = {}) => {
    const x = await open({ maxConnections: 1 });
    const a = await x.signUp();
    const slack = await a.call("/api/uptime/channel", {
        name: "s",
        kind: "slack",
        config: { url: "https://hooks.test/s/1" },
    });
    const m = await a.call("/api/uptime/monitor", {
        name: "prod",
        type: "alertmanager",
        channelIds: [slack.id],
        ...extra,
    });
    const post = (payload: unknown, token = m.pushToken as string, method = "POST") =>
        x.app.handle(
            new Request(`http://localhost/api/alertmanager/${token}`, {
                method,
                ...(method === "GET"
                    ? {}
                    : { body: typeof payload === "string" ? payload : JSON.stringify(payload) }),
            }),
        );
    const send = async (...alerts: ReturnType<typeof alert>[]) => {
        await expectStatus(await post(body(...alerts)), 200);
        await x.settle();
    };
    const view = async () => (await a.call("/api/uptime/overview")).monitors[0];
    const state = async () => (await view()).state as string;
    const incidentRows = async () => (await x.rows(incidents)) as any[];
    const titles = () => x.notifier.sent.map((s) => s.notice.title);
    const sweep = async (now?: number) => {
        await x.checkDue(now);
        await x.settle();
    };
    return { x, a, m, post, send, view, state, incidentRows, titles, sweep };
};

suite("Alertmanager monitors", () => {
    it("gets a secret address and counts at once", async () => {
        const { m } = await start({ retries: 5, intervalSec: 3600, invert: true });
        expect(m.pushToken).toMatch(/^[A-Za-z0-9_-]{32}$/);
        expect(m).toMatchObject({ retries: 0, intervalSec: 60, invert: false });
    });

    it("waits like a new monitor until the first call, however long, then is up if nothing counts", async () => {
        const { x, a, m, send, view, sweep } = await start({ matchers: "severity=critical" });
        await a.call("/api/uptime/status-page", {
            title: "Status",
            slug: "status",
            description: "",
            groups: [{ name: "Services", monitorIds: [m.id] }],
        });
        const page = async () =>
            (await x.send("/api/uptime/public-status?slug=status", "GET")).json() as Promise<any>;
        await sweep();
        await sweep(Date.now() + HOUR);
        expect(await view()).toMatchObject({
            state: "pending",
            target: "alertmanager",
            uptime24h: null,
            uptime30d: null,
            avgLatencyMs: null,
            alertLastCallAt: null,
        });
        expect(await x.rows(checks)).toEqual([]);
        expect(await page()).toMatchObject({
            overall: "unknown",
            groups: [{ monitors: [{ state: "pending", uptime90d: null }] }],
        });
        const { badgeToken } = await (async () => {
            await a.call("/api/uptime/set-monitor-badges", { id: m.id, enabled: true });
            return view();
        })();
        const badge = await x.app.handle(
            new Request(`http://localhost/badge/${badgeToken}/status.svg`),
        );
        expect(await badge.text()).toContain("pending");

        await send(alert("Noise", { labels: { severity: "warning" } }));
        expect(await view()).toMatchObject({ state: "up", uptime24h: 100 });
    });

    it("opens one incident for a real firing call, tells the channels, and closes it on resolved", async () => {
        const { x, post, view, incidentRows, titles } = await start();
        await expectStatus(await post(await fixture("firing")), 200);
        await x.settle();
        const down = await view();
        expect(down).toMatchObject({ state: "down" });
        expect(down.last.error).toBe("HighErrorRate (5xx above 5% for 5 minutes)");
        expect(down.alertLastCallAt).toBeGreaterThan(0);
        expect(titles()).toEqual(["[DOWN] prod"]);
        expect(await incidentRows()).toMatchObject([
            { resolvedAt: null, reason: "HighErrorRate (5xx above 5% for 5 minutes)" },
        ]);

        await expectStatus(await post(await fixture("resolved")), 200);
        await x.settle();
        expect((await view()).state).toBe("up");
        expect(titles()).toEqual(["[DOWN] prod", "[UP] prod"]);
        expect((await incidentRows())[0].resolvedAt).toBeGreaterThan(0);
    });

    it("changes nothing when the same call comes twice", async () => {
        const { x, post, titles, incidentRows } = await start();
        for (const name of ["firing", "firing", "repeated"]) {
            await expectStatus(await post(await fixture(name)), 200);
            await x.settle();
        }
        expect(titles()).toEqual(["[DOWN] prod"]);
        expect(await incidentRows()).toHaveLength(1);
        expect(await x.rows(monitorAlerts)).toHaveLength(1);
        expect(await x.rows(checks)).toHaveLength(1);
    });

    it("follows a group as alerts join, resolve one by one, and all resolve", async () => {
        const { x, post, view } = await start();
        const call = async (name: string) => {
            await expectStatus(await post(await fixture(name)), 200);
            await x.settle();
            return view();
        };
        expect((await call("grouped")).state).toBe("down");
        expect((await call("mixed")).state).toBe("down");
        expect((await call("resolved")).state).toBe("up");
    });

    it("accepts a truncated call", async () => {
        const { x, post, state } = await start();
        const payload = await fixture("truncated");
        expect(payload.truncatedAlerts).toBeGreaterThan(0);
        await expectStatus(await post(payload), 200);
        await x.settle();
        expect(await state()).toBe("down");
        expect(await x.rows(monitorAlerts)).toHaveLength(2);
    });

    it("does not let one group's resolved close another group's alert", async () => {
        const { send, state } = await start();
        await send(alert("A"));
        await send(alert("B"));
        await send(resolved("A"));
        expect(await state()).toBe("down");
        await send(resolved("B"));
        expect(await state()).toBe("up");
    });

    it("opens again for an alert that lapsed and came straight back, as Alertmanager sends it", async () => {
        const { x, post, state, titles, incidentRows, sweep } = await start();
        const lapsed = await fixture("lapsed");
        const returned = await fixture("returned");
        const firing = { ...returned, alerts: [...returned.alerts] };
        for (const payload of [firing, lapsed, returned]) {
            await expectStatus(await post(payload), 200);
            await x.settle();
        }
        // Held for a moment, in case a resolved notice is on its way behind it.
        expect(await state()).toBe("up");
        await sweep(Date.now() + HOLD_MS + 1000);
        expect(await state()).toBe("down");
        expect(titles()).toEqual(["[DOWN] prod", "[UP] prod", "[DOWN] prod"]);
        expect(await incidentRows()).toHaveLength(2);
    });

    it("keeps a held alert open when the resolved notice before it is repeated", async () => {
        const { send, state, sweep } = await start();
        const startsAt = Date.now() - 60_000;
        const old = resolved("A", { startsAt, endsAt: startsAt + 1000 });
        await send(alert("A", { startsAt }));
        await send(old);
        await send(alert("A", { startsAt }));
        // The clock moves on too: a call older than the last check changes nothing.
        setSystemTime(new Date(Date.now() + HOLD_MS + 1000));
        await sweep();
        expect(await state()).toBe("down");
        await send(old);
        expect(await state()).toBe("down");
        await send(resolved("A", { startsAt }));
        expect(await state()).toBe("up");
    });

    it("is not fooled by a resolved notice dated in the future into hiding the next one", async () => {
        const { send, state, sweep } = await start();
        const startsAt = Date.now() - 60_000;
        await send(alert("A", { startsAt }));
        await send(resolved("A", { startsAt, endsAt: Date.now() + HOUR }));
        await send(alert("A", { startsAt }));
        await send(resolved("A", { startsAt }));
        setSystemTime(new Date(Date.now() + HOLD_MS + 1000));
        await sweep();
        expect(await state()).toBe("up");
    });

    it("knows a repeated resolved notice from a clock that runs ahead", async () => {
        const { send, state, sweep } = await start();
        const startsAt = Date.now() + HOUR;
        const old = resolved("A", { startsAt, endsAt: startsAt + 1000 });
        await send(alert("A", { startsAt }));
        await send(old);
        await send(alert("A", { startsAt }));
        setSystemTime(new Date(Date.now() + HOLD_MS + 1000));
        await sweep();
        expect(await state()).toBe("down");
        await send(old);
        expect(await state()).toBe("down");
        await send(resolved("A", { startsAt, endsAt: startsAt + 2000 }));
        expect(await state()).toBe("up");
    });

    it("does not open a held alert that a newer resolved notice follows", async () => {
        const { send, state, titles, sweep } = await start();
        const startsAt = Date.now() - 60_000;
        await send(alert("A", { startsAt }));
        await send(resolved("A", { startsAt, endsAt: startsAt + 1000 }));
        await send(alert("A", { startsAt }));
        await send(resolved("A", { startsAt, endsAt: startsAt + 2000 }));
        await sweep(Date.now() + HOLD_MS + 61_000);
        expect(await state()).toBe("up");
        expect(titles()).toEqual(["[DOWN] prod", "[UP] prod"]);
    });

    it("closes on a resolved notice from a clock that ran ahead", async () => {
        const { send, state } = await start();
        const ahead = Date.now() + HOUR;
        await send(alert("A", { startsAt: ahead }));
        await send(resolved("A", { startsAt: ahead, endsAt: Date.now() + 1000 }));
        expect(await state()).toBe("up");
    });

    it("keeps both alerts of two calls that arrive at once, with one incident", async () => {
        const { x, post, state, incidentRows, titles } = await start();
        const answers = await Promise.all([post(body(alert("A"))), post(body(alert("B")))]);
        expect(answers.map((r) => r.status)).toEqual([200, 200]);
        await x.settle();
        expect(await x.rows(monitorAlerts)).toHaveLength(2);
        expect(await state()).toBe("down");
        expect(await incidentRows()).toHaveLength(1);
        expect(titles()).toEqual(["[DOWN] prod"]);

        await Promise.all([post(body(resolved("A"))), post(body(alert("C")))]);
        await x.settle();
        expect(await state()).toBe("down");
        await Promise.all([post(body(resolved("B"))), post(body(resolved("C")))]);
        await x.settle();
        expect(await state()).toBe("up");
        expect(titles()).toEqual(["[DOWN] prod", "[UP] prod"]);
    });

    it("names every firing alert at once, though its groups arrive one call at a time", async () => {
        const { x, send, view } = await start();
        for (const name of ["A", "B", "C", "D"]) await send(alert(name));
        expect((await view()).last.error).toMatch(/ and 2 more$/);
        expect(await x.rows(checks)).toHaveLength(1);
    });

    it("counts only the alerts its matchers accept, and applies new matchers without a call", async () => {
        const { a, m, send, state, sweep } = await start({ matchers: "severity=critical" });
        await send(alert("Warn", { labels: { severity: "warning" } }));
        expect(await state()).toBe("up");
        await send(alert("Crit", { labels: { severity: "critical" } }));
        expect(await state()).toBe("down");
        await crudOf(a, "monitor").update(m.id, { matchers: "severity=page" });
        await sweep();
        expect(await state()).toBe("up");
        await crudOf(a, "monitor").update(m.id, { matchers: 'severity=~"warn.*"' });
        await sweep();
        expect(await state()).toBe("down");
    });

    it("judges a call by the matchers saved while it was on its way", async () => {
        const { x, a, m, state, incidentRows } = await start({ matchers: "severity=critical" });
        const [before] = (await x.rows(monitors)) as any[];
        await crudOf(a, "monitor").update(m.id, { matchers: "severity=page" });
        const late = parseWebhook(
            JSON.stringify(body(alert("Crit", { labels: { severity: "critical" } }))),
        )!;
        await x.app.runPromise(Effect.flatMap(Checks, (c) => c.heed(before, late)));
        await x.settle();
        expect(await state()).toBe("up");
        expect(await incidentRows()).toEqual([]);
    });

    it("tries a matcher again after it ran out of time", async () => {
        const { send, state, sweep } = await start({ matchers: 'team=~"web"' });
        stall();
        await send(alert("A", { labels: { team: "db" } }));
        expect(await state()).toBe("down");
        globalThis.Worker = RealWorker;
        await sweep(Date.now() + 61_000);
        expect(await state()).toBe("up");
    });

    it("keeps an alert its matchers rejected when a repeat runs out of time", async () => {
        const { send, state } = await start({ matchers: 'team=~"web"' });
        await send(alert("A", { labels: { team: "db" } }));
        stall();
        await send(alert("A", { labels: { team: "db" } }));
        expect(await state()).toBe("up");
    });

    it("does not let a verdict that ran out of time replace one that did not", async () => {
        const { x, a, m, state, send, sweep } = await start();
        await send(alert("A", { labels: { team: "db" } }));
        await crudOf(a, "monitor").update(m.id, { matchers: 'team=~"web"' });
        const [row] = (await x.rows(monitors)) as any[];
        stall();
        const late = await rematch(x.db, row);
        globalThis.Worker = RealWorker;
        await sweep();
        await x.app.runPromise(
            Effect.flatMap(database.Database, (db) =>
                Brick.runInTransaction(
                    db,
                    (tx) => storeVerdicts(tx, row, late) as Effect.Effect<void>,
                ),
            ),
        );
        expect((await x.rows(monitorAlerts)) as any[]).toMatchObject([{ matches: false }]);
        expect(await state()).toBe("up");
    });

    it("refuses bad matchers when saving", async () => {
        const { a, m } = await start();
        const create = await crudOf(a, "monitor").create({
            name: "x",
            type: "alertmanager",
            matchers: 'service=~"("',
        });
        expect(create.status).toBe(400);
        expect(await create.text()).toContain("regular expression");
        await expectStatus(await crudOf(a, "monitor").update(m.id, { matchers: "severity" }), 400);
        await expectStatus(await crudOf(a, "monitor").update(m.id, { alertExpiryHours: 0 }), 400);
    });

    it("drops an alert that is never repeated, and says so on the incident and in the notice", async () => {
        const { x, a, send, state, sweep, incidentRows, titles } = await start();
        await send(alert("DiskFull"));
        const sent = Date.now();
        await sweep(sent + 23 * HOUR);
        expect(await state()).toBe("down");
        await sweep(sent + 25 * HOUR);
        expect(await state()).toBe("up");
        expect(await x.rows(monitorAlerts)).toEqual([]);
        const note = "Dropped after 24 hours without a repeat or a resolved notice: DiskFull";
        expect(await incidentRows()).toMatchObject([{ note, resolvedAt: sent + 25 * HOUR }]);
        expect(titles()).toEqual(["[DOWN] prod", "[UP] prod"]);
        expect(x.notifier.sent[1]!.notice.text).toContain(note);
        const recent = await x.app.runPromise(
            Effect.flatMap(Queries, (q) => q.changes(a.orgId, 0, sent + 26 * HOUR)),
        );
        expect(recent.find((c) => c.event === "up")?.detail).toBe(note);
    });

    it("takes its own expiry time, keeps a repeated alert, and notes a drop while still down", async () => {
        const { send, state, sweep, incidentRows } = await start({ alertExpiryHours: 2 });
        const began = Date.now();
        await send(alert("Old"), alert("Kept"));
        setSystemTime(new Date(began + 1.5 * HOUR));
        await send(alert("Kept", { startsAt: began - 60_000 }));
        await sweep(began + 2.5 * HOUR);
        expect(await state()).toBe("down");
        expect((await incidentRows())[0]).toMatchObject({
            resolvedAt: null,
            note: "Dropped after 2 hours without a repeat or a resolved notice: Old",
        });
        await sweep(began + 4 * HOUR);
        expect(await state()).toBe("up");
        expect((await incidentRows())[0].note).toContain("Kept. Dropped after 2 hours");
    });

    it("keeps the note short enough to send, however many times alerts are dropped", async () => {
        const { x, send, sweep, incidentRows } = await start({ alertExpiryHours: 1 });
        const began = Date.now();
        const many = (from: string) =>
            Array.from({ length: 5 }, (_, i) => alert(`${from}${i}`.padEnd(100, "n")));
        await send(...many("a"));
        setSystemTime(new Date(began + 0.5 * HOUR));
        await send(...many("b"));
        await sweep(began + 1.1 * HOUR);
        await sweep(began + 1.6 * HOUR);
        const { note } = (await incidentRows())[0];
        expect(note.length).toBeLessThanOrEqual(600);
        // The latest drop is the one that closed the incident, so it is the one that stays whole.
        for (const i of [0, 4]) expect(note).toContain(`b${i}`.padEnd(100, "n"));
        expect(x.notifier.sent.at(-1)!.notice.text.length).toBeLessThan(700);
    });

    it("raises no incident during maintenance, and one right after if the alert still fires", async () => {
        const { x, a, m, send, sweep, incidentRows } = await start();
        const window = await a.call("/api/uptime/maintenance", {
            title: "Deploy",
            kind: "manual",
            monitorIds: [m.id],
        });
        await send(alert("A"));
        expect(await incidentRows()).toEqual([]);
        await send(alert("A"));
        await send(alert("A"));
        expect(await x.rows(checks)).toHaveLength(1);
        await crudOf(a, "maintenance").update(window.id, { active: false });
        await sweep(Date.now() + 61_000);
        expect(await incidentRows()).toHaveLength(1);
    });

    it("measures uptime over time, not by how often it is called", async () => {
        const { x, send, sweep } = await start();
        await send(alert("A"));
        await send(alert("A"));
        await send(alert("A"));
        await sweep(Date.now() + 61_000);
        const rows = ((await x.rows(checks)) as any[]).map((c) => c.ok).sort();
        expect(rows).toEqual([false, false]);
    });

    it("shows on the status page", async () => {
        const { x, a, m, send } = await start();
        await a.call("/api/uptime/status-page", {
            title: "Status",
            slug: "status",
            description: "",
            groups: [{ name: "Services", monitorIds: [m.id] }],
        });
        await send(alert("A"));
        const page = await x.send("/api/uptime/public-status?slug=status", "GET");
        expect(await page.json()).toMatchObject({
            overall: "outage",
            groups: [{ monitors: [{ name: "prod", state: "down" }] }],
            incidents: [{ monitor: "prod" }],
        });
    });

    it("answers 404, 405, 400 and 413 for what it cannot take, and changes nothing", async () => {
        const { x, a, m, post } = await start();
        const push = await a.call("/api/uptime/monitor", { name: "job", type: "push" });
        await expectStatus(await post(body(alert("A")), "x".repeat(32)), 404);
        await expectStatus(await post(body(alert("A")), "short"), 404);
        await expectStatus(await post(body(alert("A")), push.pushToken), 404);
        const asPush = await x.app.handle(new Request(`http://localhost/api/push/${m.pushToken}`));
        expect(asPush.status).toBe(404);
        await expectStatus(await post(null, m.pushToken, "GET"), 405);
        await expectStatus(await post("hello"), 400);
        await expectStatus(await post({ status: "firing" }), 400);
        await expectStatus(await post("x".repeat(2 * 1024 * 1024 + 1)), 413);
        expect(await x.rows(monitorAlerts)).toEqual([]);
    });

    it("takes a NUL byte in a label without failing", async () => {
        const { send, state } = await start();
        await send(alert("A\u0000B", { fingerprint: "f", labels: { "k\u0000": "v\u0000" } }));
        expect(await state()).toBe("down");
    });

    it("keeps a bounded number of alerts, and the ones that count before the rest", async () => {
        const { x, send, state } = await start({ matchers: "severity=critical" });
        await send(alert("Crit", { labels: { severity: "critical" } }));
        const noise = Array.from({ length: MAX_TRACKED + 5 }, (_, i) =>
            alert("Noise", { fingerprint: `n${i}` }),
        );
        setSystemTime(new Date(Date.now() + 1000));
        await send(...noise);
        const held = (await x.rows(monitorAlerts)) as any[];
        expect(held).toHaveLength(MAX_TRACKED);
        expect(held.filter((r) => r.matches)).toHaveLength(1);
        expect(await state()).toBe("down");
    });

    it("reports an alert whose text a length limit would cut inside an emoji", async () => {
        const { send, state, titles } = await start();
        const at = (length: number) => `${"x".repeat(length - 1)}\u{1F525} and more`;
        await send(alert(at(100), { summary: at(80), fingerprint: "f" }));
        await send(alert("B\uD800", { summary: at(300) }));
        expect(await state()).toBe("down");
        expect(titles()).toEqual(["[DOWN] prod"]);
    });

    it("stores a bounded number and length of labels, and still matches on all that came", async () => {
        const { x, a, m, send, state, sweep } = await start({ matchers: "severity=critical" });
        const many = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`l${i}`, "v"]));
        const big = { severity: "critical", blob: "b".repeat(100_000), ...many };
        await send(alert("A", { labels: big }));
        expect(await state()).toBe("down");
        const [{ labels }] = (await x.rows(monitorAlerts)) as any[];
        const kept = Object.entries(labels as Record<string, string>);
        expect(kept.length).toBeLessThanOrEqual(64);
        expect(kept.join().length).toBeLessThanOrEqual(10_000);
        expect(labels).toMatchObject({ severity: "critical", alertname: "A" });
        await crudOf(a, "monitor").update(m.id, { matchers: 'severity=~"crit.*"' });
        await sweep();
        expect(await state()).toBe("down");
    });

    it("answers 400 to an update that only sets fields to null, as for any monitor", async () => {
        const { a, m } = await start();
        for (const data of [{ name: null }, { headers: null }, { matchers: null }, {}])
            await expectStatus(await crudOf(a, "monitor").update(m.id, data), 400);
        await expectStatus(await crudOf(a, "monitor").update(m.id, { retries: 3 }), 200);
    });

    it("answers 200 and does nothing while paused", async () => {
        const { x, post } = await start({ paused: true });
        const response = await post(body(alert("A")));
        expect(await response.json()).toEqual({ ok: true, paused: true });
        expect(await x.rows(monitorAlerts)).toEqual([]);
    });

    it("gives a resumed monitor's alerts their full time again, however long the pause", async () => {
        const { a, m, send, state, sweep, titles } = await start({ alertExpiryHours: 1 });
        const began = Date.now();
        await send(alert("A"));
        await crudOf(a, "monitor").update(m.id, { paused: true });
        setSystemTime(new Date(began + 3 * HOUR));
        await crudOf(a, "monitor").update(m.id, { paused: false });
        await sweep(began + 3 * HOUR + 1000);
        expect(await state()).toBe("down");
        expect(titles()).toEqual(["[DOWN] prod"]);
        await sweep(began + 4.1 * HOUR);
        expect(await state()).toBe("up");
    });

    it("does not lose a held alert to a pause", async () => {
        const { a, m, send, state, sweep } = await start({ alertExpiryHours: 1 });
        const began = Date.now();
        const startsAt = began - 60_000;
        await send(alert("A", { startsAt }));
        await send(resolved("A", { startsAt, endsAt: startsAt + 1000 }));
        await send(alert("A", { startsAt }));
        await crudOf(a, "monitor").update(m.id, { paused: true });
        setSystemTime(new Date(began + 3 * HOUR));
        await crudOf(a, "monitor").update(m.id, { paused: false });
        await sweep(began + 3 * HOUR + HOLD_MS + 1000);
        expect(await state()).toBe("down");
    });

    it("limits how often one address is called, and not the others", async () => {
        const { a, post } = await start({ paused: true });
        const other = await a.call("/api/uptime/monitor", {
            name: "other",
            type: "alertmanager",
            paused: true,
        });
        for (let i = 0; i < CALLS_PER_MINUTE; i++) expect((await post("{}")).status).toBe(200);
        const limited = await post("{}");
        expect(limited.status).toBe(429);
        expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
        await expectStatus(await post("{}", other.pushToken), 200);
    });

    it("refuses a manual check, and forgets its alerts when deleted", async () => {
        const { x, a, m, send } = await start();
        await send(alert("A"));
        await expectStatus(await a.raw("/api/uptime/check", { id: m.id }), 400);
        await expectStatus(await crudOf(a, "monitor").remove(m.id), 200);
        expect(await x.rows(monitorAlerts)).toEqual([]);
        expect(await x.rows(monitors)).toEqual([]);
    });

    it("is created, changed and read by an agent, which gets the receivers block once", async () => {
        const { x, a } = await start();
        const { key } = await a.call("/api/uptime/create-api-key", {
            name: "agent",
            access: "write",
        });
        const tool = async (name: string, args: Record<string, unknown>) => {
            const response = await x.send(
                "/mcp",
                "POST",
                { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
                { accept: "application/json, text/event-stream", "x-api-key": key },
            );
            const json = (await response.json()) as any;
            return JSON.parse(json.result.content[0].text);
        };
        const made = (
            await tool("create_monitors", {
                monitors: [{ type: "alertmanager", matchers: "severity=critical" }],
            })
        ).results[0];
        expect(made).toMatchObject({ ok: true, name: "Alertmanager", type: "alertmanager" });
        expect(made.webhookUrl).toMatch(
            /^http:\/\/localhost:5179\/api\/alertmanager\/[A-Za-z0-9_-]{32}$/,
        );
        expect(made.receivers).toContain(`- url: ${made.webhookUrl}`);
        expect(made.receivers).toContain(`- name: wakebird-${made.id.slice(0, 8)}\n`);

        expect(await tool("update_monitor", { id: made.id, alertExpiryHours: 6 })).toMatchObject({
            ok: true,
        });
        const read = await tool("get_monitor", { id: made.id });
        expect(read).toMatchObject({
            type: "alertmanager",
            matchers: "severity=critical",
            alertExpiryHours: 6,
            lastCallAt: null,
            avgResponseMs: null,
            responseTimes: [],
        });
        const badges = await tool("set_monitor_badges", { id: made.id, enabled: true });
        expect(Object.keys(badges.badges)).toEqual([
            "status",
            "uptime24h",
            "uptime7d",
            "uptime30d",
        ]);
        const secret = made.webhookUrl.split("/").at(-1);
        expect(JSON.stringify(read)).not.toContain(secret);
    });
});
