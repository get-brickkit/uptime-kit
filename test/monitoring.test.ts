import { expect, it, setSystemTime } from "bun:test";
import * as Brick from "@brickkit/core";
import { sql } from "drizzle-orm";
import { channels, checks, dailyStats, incidents, maintenance, monitors } from "../src/schema";
import { DAY_MS, utcDay } from "../src/logic";
import { describeDatabase } from "./db";
import { crudOf, open } from "./helpers";
import { targets } from "../src/services/uptime/listeners/notify.listener";

const suite = describeDatabase;

async function start(monitor: Record<string, unknown> = {}, options?: Parameters<typeof open>[0]) {
    const x = await open(options);
    const a = await x.signUp();
    const m = await x.addMonitor(a, monitor);
    const overview = async () => (await a.call("/api/uptime/overview")).monitors[0];
    return { x, a, m, overview };
}

suite("a check", () => {
    it("records the probe's result and its latency, and a failed probe as down with a reason", async () => {
        const { x, a, m } = await start({ retries: 5 });
        expect(await a.call("/api/uptime/check", { id: m.id })).toEqual({
            ok: true,
            status: 200,
            latencyMs: 12,
            error: null,
        });
        x.world.down.add("https://site.test/");
        expect(await a.call("/api/uptime/check", { id: m.id })).toEqual({
            ok: false,
            status: null,
            latencyMs: 0,
            error: "connection refused",
        });
        const rows = (await x.rows(checks)) as any[];
        expect(rows.map((r) => [r.ok, r.status, r.latencyMs, r.error])).toEqual(
            expect.arrayContaining([
                [true, 200, 12, null],
                [false, null, 0, "connection refused"],
            ]),
        );
    });

    it("times only the attempt that answered: the figure is the probe's, not the wall clock", async () => {
        const { x, a, m, overview } = await start();
        x.world.latencyMs = 7;
        await a.call("/api/uptime/check", { id: m.id });
        x.world.down.add("https://site.test/");
        await a.call("/api/uptime/check", { id: m.id });
        x.world.down.clear();
        x.world.latencyMs = 9;
        await a.call("/api/uptime/check", { id: m.id });
        expect(await overview()).toMatchObject({ avgLatencyMs: 8, last: { latencyMs: 9 } });
    });
});

suite("retries before down", () => {
    it("tolerates its retries, then goes down once, and opens one incident", async () => {
        const { x, a, m, overview } = await start({ retries: 2 });
        x.world.down.add("https://site.test/");
        for (const [i, state] of [
            ["1", "pending"],
            ["2", "pending"],
        ] as const) {
            await a.call("/api/uptime/check", { id: m.id });
            expect(await overview()).toMatchObject({ state, failures: Number(i) });
        }
        await x.settle();
        expect(await x.rows(incidents)).toEqual([]);
        await a.call("/api/uptime/check", { id: m.id });
        expect(await overview()).toMatchObject({
            state: "down",
            failures: 3,
            downSince: expect.any(Number),
        });
        await a.call("/api/uptime/check", { id: m.id });
        await x.settle();
        expect(await x.rows(incidents)).toHaveLength(1);
    });

    it("a success in between starts the count again", async () => {
        const { x, a, m, overview } = await start({ retries: 1 });
        const flip = async (down: boolean) => {
            if (down) x.world.down.add("https://site.test/");
            else x.world.down.clear();
            await a.call("/api/uptime/check", { id: m.id });
        };
        await flip(true);
        await flip(false);
        await flip(true);
        expect(await overview()).toMatchObject({ state: "up", failures: 1 });
        await x.settle();
        expect(await x.rows(incidents)).toEqual([]);
    });
});

suite("due-ness, pause and the schedule", () => {
    it("checks a monitor when its interval has passed, and a failing one again after 20 seconds", async () => {
        const { x } = await start({ intervalSec: 60, retries: 2 });
        const t0 = Date.now();
        expect(await x.checkDue(t0)).toBe(1);
        expect(await x.checkDue(t0 + 59_000)).toBe(0);
        expect(await x.checkDue(t0 + 60_000)).toBe(1);
        x.world.down.add("https://site.test/");
        expect(await x.checkDue(t0 + 120_000)).toBe(1);
        expect(await x.checkDue(t0 + 139_000)).toBe(0);
        expect(await x.checkDue(t0 + 140_000)).toBe(1);
    });

    it("skips a paused monitor until it is resumed, but a manual check still works", async () => {
        const { x, a, m } = await start();
        await crudOf(a, "monitor").update(m.id, { paused: true });
        expect(await x.checkDue()).toBe(0);
        expect(await a.call("/api/uptime/check", { id: m.id })).toMatchObject({ ok: true });
        expect((await a.call("/api/uptime/overview")).monitors[0].paused).toBe(true);
        await crudOf(a, "monitor").update(m.id, { paused: false });
        expect(await x.checkDue(Date.now() + 120_000)).toBe(1);
    });

    it("runs from the schedule that fires every five seconds", async () => {
        const { x, overview } = await start();
        const schedules = x.app.events!.schedules!;
        const base = Math.ceil(Date.now() / 5000) * 5000;
        try {
            setSystemTime(new Date(base - 1000));
            await schedules.drain();
            setSystemTime(new Date(base + 100));
            await schedules.drain();
            expect(await overview()).toMatchObject({ state: "up", last: { ok: true } });
        } finally {
            setSystemTime();
        }
    });
});

suite("incidents from events", () => {
    it("opens an incident when a monitor goes down and closes it, with its duration, when it is back", async () => {
        const { x, a, m } = await start({ retries: 0 });
        x.world.down.add("https://site.test/");
        await a.call("/api/uptime/check", { id: m.id });
        await x.settle();
        const [open] = await crudOf(a, "incident").list();
        expect(open).toMatchObject({
            monitorId: m.id,
            resolvedAt: null,
            durationMs: null,
            reason: "connection refused",
        });
        await Bun.sleep(15);
        x.world.down.clear();
        await a.call("/api/uptime/check", { id: m.id });
        await x.settle();
        const list = await crudOf(a, "incident").list();
        expect(list).toHaveLength(1);
        expect(list[0]).toMatchObject({ id: open.id, startedAt: open.startedAt });
        expect(list[0].resolvedAt).toBeGreaterThan(list[0].startedAt);
        expect(list[0].durationMs).toBe(list[0].resolvedAt - list[0].startedAt);
    });

    it("is idempotent when an event is delivered twice, and in either order", async () => {
        const { x, a, m } = await start();
        const down = {
            orgId: a.orgId,
            monitorId: m.id,
            name: "site",
            incidentId: "inc-1",
            since: 1000,
            at: 1100,
            reason: "boom",
        };
        const up = {
            orgId: a.orgId,
            monitorId: m.id,
            name: "site",
            incidentId: "inc-1",
            since: 1000,
            at: 5000,
            durationMs: 4000,
        };
        await x.app.runPromise(Brick.emitEvent("uptime.monitorDown", down));
        await x.app.runPromise(Brick.emitEvent("uptime.monitorDown", down));
        await x.settle();
        expect(await x.rows(incidents)).toHaveLength(1);
        await x.app.runPromise(Brick.emitEvent("uptime.monitorUp", { ...up, incidentId: "inc-2" }));
        await x.settle();
        await x.app.runPromise(
            Brick.emitEvent("uptime.monitorDown", { ...down, incidentId: "inc-2" }),
        );
        await x.app.runPromise(Brick.emitEvent("uptime.monitorUp", up));
        await x.app.runPromise(Brick.emitEvent("uptime.monitorUp", up));
        await x.settle();
        const rows = (await x.rows(incidents)) as any[];
        expect(rows).toHaveLength(2);
        for (const row of rows.filter((r) => r.id === "inc-2" || r.id === "inc-1"))
            expect(row).toMatchObject({ resolvedAt: 5000, durationMs: 4000 });
        expect(rows.find((r) => r.id === "inc-2")).toMatchObject({
            reason: "boom",
            startedAt: 1000,
        });
    });
});

suite("notifications", () => {
    const channel = (a: any, name: string, kind: string, target: string) =>
        a.call("/api/uptime/channel", {
            name,
            kind,
            config: kind === "email" ? { email: target } : { url: target },
        }) as Promise<{ id: string }>;

    it("fans out to the channels attached to the monitor, and to no others", async () => {
        const { x, a, m } = await start({ retries: 0 });
        const slack = await channel(a, "slack", "slack", "https://hooks.test/s/1");
        const mail = await channel(a, "mail", "email", "ops@example.com");
        await channel(a, "unused", "discord", "https://hooks.test/d/1");
        await crudOf(a, "monitor").update(m.id, { channelIds: [slack.id, mail.id] });
        x.world.down.add("https://site.test/");
        await a.call("/api/uptime/check", { id: m.id });
        await x.settle();
        expect(
            x.notifier.sent.map((s) => [s.kind, s.target, s.notice.event, s.notice.title]),
        ).toEqual(
            expect.arrayContaining([
                ["slack", "https://hooks.test/s/1", "monitor.down", "[DOWN] site"],
                ["email", "ops@example.com", "monitor.down", "[DOWN] site"],
            ]),
        );
        expect(x.notifier.sent).toHaveLength(2);
        x.world.down.clear();
        await a.call("/api/uptime/check", { id: m.id });
        await x.settle();
        expect(x.notifier.sent.filter((s) => s.notice.event === "monitor.up")).toHaveLength(2);
    });

    it("retries a delivery without telling a channel twice what it already got", async () => {
        const { x, a, m } = await start(
            { retries: 0 },
            // A real backoff: with the tests' 1 ms, one drain can use up every attempt.
            { dispatch: { timer: false } },
        );
        const good = await channel(a, "good", "slack", "https://hooks.test/good");
        const bad = await channel(a, "bad", "webhook", "https://hooks.test/bad");
        await crudOf(a, "monitor").update(m.id, { channelIds: [good.id, bad.id] });
        x.notifier.failing.add("https://hooks.test/bad");
        x.world.down.add("https://site.test/");
        await a.call("/api/uptime/check", { id: m.id });
        await x.app.events!.drain();
        expect(x.notifier.sent.map((s) => s.target)).toEqual(["https://hooks.test/good"]);
        x.notifier.failing.clear();
        try {
            setSystemTime(new Date(Date.now() + 60_000));
            await x.settle();
        } finally {
            setSystemTime();
        }
        expect(x.notifier.sent.map((s) => s.target).sort()).toEqual([
            "https://hooks.test/bad",
            "https://hooks.test/good",
        ]);
    });

    it("retries only the Apprise URLs that did not get the alert", async () => {
        const { x, a, m } = await start({ retries: 0 }, { dispatch: { timer: false } });
        const both = await a.call("/api/uptime/channel", {
            name: "both",
            kind: "apprise",
            config: { server: "https://apprise.test", urls: "ntfy://good\nntfy://bad" },
        });
        await crudOf(a, "monitor").update(m.id, { channelIds: [both.id] });
        x.notifier.failing.add("ntfy://bad");
        x.world.down.add("https://site.test/");
        await a.call("/api/uptime/check", { id: m.id });
        await x.app.events!.drain();
        expect(x.notifier.sent.map((s) => s.target)).toEqual(["ntfy://good"]);
        x.notifier.failing.clear();
        try {
            setSystemTime(new Date(Date.now() + 60_000));
            await x.settle();
        } finally {
            setSystemTime();
        }
        expect(x.notifier.sent.map((s) => s.target)).toEqual(["ntfy://good", "ntfy://bad"]);
    });

    it("sends a working channel its alert at once, and once, while other channels' Apprise URLs hang", async () => {
        const { x, a, m } = await start({ retries: 0 }, { dispatch: { timer: false } });
        const dead = ["a", "b"].map((n) => Array.from({ length: 13 }, (_, i) => `ntfy://${n}${i}`));
        const ids: string[] = [];
        for (const urls of dead) {
            const made = await a.call("/api/uptime/channel", {
                name: "dead",
                kind: "apprise",
                config: { server: "https://apprise.test", urls: urls.join("\n") },
            });
            ids.push(made.id);
            for (const url of urls) x.notifier.hanging.add(url);
        }
        const hook = await channel(a, "hook", "webhook", "https://hooks.test/hook");
        await crudOf(a, "monitor").update(m.id, { channelIds: [...ids, hook.id] });
        x.world.down.add("https://site.test/");
        await a.call("/api/uptime/check", { id: m.id });
        const first = x.app.events!.drain();
        // Well before the 15 s after which a dead channel gives up, so the webhook did not wait for one.
        for (let i = 0; i < 100 && x.notifier.sent.length === 0; i++) await Bun.sleep(100);
        expect(x.notifier.sent.map((s) => s.target)).toEqual(["https://hooks.test/hook"]);
        // The delivery ends on its own: each dead channel gives up well before the delivery's 60 s.
        await first;
        x.notifier.hanging.clear();
        try {
            setSystemTime(new Date(Date.now() + 60_000));
            await x.settle();
        } finally {
            setSystemTime();
        }
        expect(x.notifier.sent.map((s) => s.target).sort()).toEqual(
            ["https://hooks.test/hook", ...dead.flat()].sort(),
        );
    });

    it("sends an Apprise URL once when the list is edited between tries", async () => {
        const { x, a, m } = await start({ retries: 0 }, { dispatch: { timer: false } });
        const server = "https://apprise.test";
        const made = await a.call("/api/uptime/channel", {
            name: "edited",
            kind: "apprise",
            config: { server, urls: "ntfy://good\nntfy://bad" },
        });
        await crudOf(a, "monitor").update(m.id, { channelIds: [made.id] });
        x.notifier.failing.add("ntfy://bad");
        x.world.down.add("https://site.test/");
        await a.call("/api/uptime/check", { id: m.id });
        await x.app.events!.drain();
        await crudOf(a, "channel").update(made.id, { config: { server, urls: "ntfy://good" } });
        try {
            setSystemTime(new Date(Date.now() + 60_000));
            await x.settle();
        } finally {
            setSystemTime();
        }
        expect(x.notifier.sent.map((s) => s.target)).toEqual(["ntfy://good"]);
    });

    it("starts each try further down an Apprise URL list, so hanging URLs cannot starve the rest", () => {
        const urls = Array.from({ length: 12 }, (_, i) => `ntfy://${i}`);
        const row = { id: "c", kind: "apprise", name: "n", config: { urls: urls.join("\n") } };
        const firstOf = (attempt: number) =>
            targets("d", row as never, attempt)[0]!.channel.config.urls;
        expect([1, 2, 3, 4].map(firstOf)).toEqual([
            "ntfy://0",
            "ntfy://5",
            "ntfy://10",
            "ntfy://3",
        ]);
        expect(targets("d", row as never, 2)).toHaveLength(12);
    });

    it("sends a test notification, and reports a channel that refuses without its URL", async () => {
        const { x, a } = await start();
        const c = await channel(a, "slack", "slack", "https://hooks.test/services/T0/B0/SECRET");
        expect(await a.call("/api/uptime/test-channel", { id: c.id })).toEqual({
            ok: true,
            error: null,
        });
        expect(x.notifier.sent[0]!.notice.event).toBe("test");
        x.notifier.failing.add("https://hooks.test/services/T0/B0/SECRET");
        const refused = await a.call("/api/uptime/test-channel", { id: c.id });
        expect(refused).toEqual({ ok: false, error: "boom" });
    });

    it("never returns a channel's secret URL", async () => {
        const { a } = await start();
        const created = await channel(
            a,
            "slack",
            "slack",
            "https://us~er:p~w@hooks.test/services/T0/B0/SE~CRET?to~ken=a~bc#fr~ag",
        );
        const shown = JSON.stringify([
            created,
            await crudOf(a, "channel").list(),
            await (await crudOf(a, "channel").get(created.id)).json(),
        ]);
        // Each has a "~", which no random id can hold.
        for (const secret of ["SE~CRET", "to~ken", "a~bc", "fr~ag", "us~er", "p~w"])
            expect(shown).not.toContain(secret);
        expect(shown).toContain("https://hooks.test/…");
        const mail = await channel(a, "mail", "email", "ops@example.com");
        expect(JSON.stringify(mail)).toContain("o***@example.com");
    });
});

suite("maintenance", () => {
    it("keeps failures from opening incidents or sending alerts, and shows the monitor as in maintenance", async () => {
        const { x, a, m, overview } = await start({ retries: 0 });
        const c = await a.call<{ id: string }>("/api/uptime/channel", {
            name: "c",
            kind: "slack",
            config: { url: "https://hooks.test/s" },
        });
        await crudOf(a, "monitor").update(m.id, { channelIds: [c.id] });
        await a.call("/api/uptime/check", { id: m.id });
        const window = await a.call<{ id: string }>("/api/uptime/maintenance", {
            title: "db upgrade",
            startsAt: Date.now() - 1000,
            endsAt: Date.now() + 3_600_000,
            monitorIds: [m.id],
        });
        x.world.down.add("https://site.test/");
        await a.call("/api/uptime/check", { id: m.id });
        await a.call("/api/uptime/check", { id: m.id });
        await x.settle();
        expect(await x.rows(incidents)).toEqual([]);
        expect(x.notifier.sent).toEqual([]);
        expect(await overview()).toMatchObject({ state: "up", failures: 0, maintenance: true });
        const rows = (await x.rows(checks)) as any[];
        expect(rows.filter((r) => r.maintenance)).toHaveLength(2);
        expect(await overview()).toMatchObject({ uptime24h: 100 });
        await crudOf(a, "maintenance").update(window.id, { endsAt: Date.now() - 1 });
        await a.call("/api/uptime/check", { id: m.id });
        await x.settle();
        expect(await x.rows(incidents)).toHaveLength(1);
        expect(x.notifier.sent).toHaveLength(1);
        expect(await overview()).toMatchObject({ state: "down", maintenance: false });
    });

    it("refuses a window that ends before it starts", async () => {
        const { a } = await start();
        const response = await a.raw("/api/uptime/maintenance", {
            title: "t",
            startsAt: 10,
            endsAt: 5,
            monitorIds: [],
        });
        expect(response.status).toBe(400);
    });
});

suite("uptime and the heartbeat bar", () => {
    it("is the share of successful checks over 24 hours, and sums daily totals over 30 days", async () => {
        const { x, a, m, overview } = await start({ retries: 10 });
        for (const down of [false, false, false, true]) {
            if (down) x.world.down.add("https://site.test/");
            else x.world.down.clear();
            await a.call("/api/uptime/check", { id: m.id });
        }
        expect(await overview()).toMatchObject({ uptime24h: 75, uptime30d: 75 });
        await (x.db as any).insert(dailyStats).values({
            id: `${m.id}:${utcDay(Date.now() - 3 * DAY_MS)}`,
            monitorId: m.id,
            day: utcDay(Date.now() - 3 * DAY_MS),
            total: 100,
            up: 90,
            latencySum: 0,
        });
        expect(await overview()).toMatchObject({ uptime24h: 75, uptime30d: 89.42 });
    });

    it("keeps the last 50 heartbeats in order, and charts 24 hours", async () => {
        const { x, a, m, overview } = await start({ intervalSec: 60 });
        const base = Date.now() - 55 * 60_000;
        for (let i = 0; i < 55; i++) await x.checkDue(base + i * 60_000);
        const beats = (await overview()).heartbeats as { at: number }[];
        expect(beats).toHaveLength(50);
        const times = beats.map((b) => b.at);
        expect(times).toEqual([...times].sort((p, q) => p - q));
        const detail = await a.call(`/api/uptime/monitor-detail?id=${m.id}`);
        expect(detail.series.length).toBeGreaterThan(3);
        expect(detail.series[0]).toMatchObject({ latencyMs: 12, down: false });
        expect(detail.days).toHaveLength(30);
    });
});

suite("the read paths", () => {
    it("send as many statements for five monitors as for one", async () => {
        const { x, a, m } = await start();
        const ids = [m.id];
        const page = async (slug: string) =>
            a.call("/api/uptime/status-page", {
                slug,
                title: slug,
                showCertExpiry: true,
                groups: [{ name: "g", monitorIds: ids }],
            });
        const session = x.db._.session;
        const prepare = session.prepareQuery;
        const count = async (path: string) => {
            let sent = 0;
            session.prepareQuery = (...args: unknown[]) => (sent++, prepare.apply(session, args));
            try {
                await a.call(path);
            } finally {
                session.prepareQuery = prepare;
            }
            return sent;
        };
        await page("one");
        const overview = await count("/api/uptime/overview");
        const status = await count("/api/uptime/public-status?slug=one");
        for (let i = 0; i < 4; i++)
            ids.push(
                (await x.addMonitor(a, { name: `${i}`, type: "cert", url: "https://c.test/" })).id,
            );
        await page("five");
        expect(overview).toBeGreaterThan(0);
        expect(await count("/api/uptime/overview")).toBe(overview);
        expect(await count("/api/uptime/public-status?slug=five")).toBe(status);
    });
});

suite("cleanup", () => {
    it("removes a monitor's checks and incidents with it, and an organization's data with the organization", async () => {
        const { x, a, m } = await start({ retries: 0 });
        x.world.down.add("https://site.test/");
        await a.call("/api/uptime/check", { id: m.id });
        await x.settle();
        expect((await crudOf(a, "monitor").remove(m.id)).status).toBe(200);
        expect(await x.rows(checks)).toEqual([]);
        expect(await x.rows(incidents)).toEqual([]);
        await x.addMonitor(a, { name: "two" });
        const db = x.db as any;
        await db
            .insert(maintenance)
            .values({ orgId: a.orgId, title: "t", startsAt: 1, endsAt: 2, monitorIds: [] });
        await db.execute(sql`delete from organization where id = ${a.orgId}`);
        expect(await x.rows(monitors)).toEqual([]);
        expect(await x.rows(maintenance)).toEqual([]);
        expect(await x.rows(channels)).toEqual([]);
    });
});
