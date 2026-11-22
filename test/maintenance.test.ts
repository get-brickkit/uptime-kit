import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import {
    currentOrNext,
    inMaintenance,
    isActive,
    occurrences,
    transitions,
    validTimezone,
    windowProblem,
    zonedToUtc,
    type Window,
} from "../src/maintenance";
import { createQueries } from "../src/queries";
import { hasDatabase } from "./db";
import { crudOf, open } from "./helpers";

const utc = (s: string) => Date.parse(`${s}Z`);
const HOUR = 3_600_000;
const win = (w: Partial<Window>): Window => ({
    startsAt: 0,
    endsAt: 0,
    monitorIds: ["m"],
    kind: "daily",
    startTime: "02:00",
    durationMin: 60,
    timezone: "UTC",
    weekdays: [],
    monthDays: [],
    ...w,
});

describe("zonedToUtc", () => {
    it("reads a wall clock in its zone, in winter and in summer", () => {
        const ny = (y: number, m: number, d: number, h: number) =>
            new Date(zonedToUtc({ y, m, d }, h, 0, "America/New_York")).toISOString();
        expect(ny(2024, 1, 15, 2)).toBe("2024-01-15T07:00:00.000Z");
        expect(ny(2024, 7, 15, 2)).toBe("2024-07-15T06:00:00.000Z");
    });

    it("moves a time the clocks skipped to when they have caught up, on either side of UTC", () => {
        // New York, spring forward 2024-03-10: 02:30 never happened.
        expect(
            new Date(zonedToUtc({ y: 2024, m: 3, d: 10 }, 2, 30, "America/New_York")).toISOString(),
        ).toBe("2024-03-10T07:30:00.000Z");
        // Sydney, spring forward 2024-10-06: 02:30 never happened.
        expect(
            new Date(zonedToUtc({ y: 2024, m: 10, d: 6 }, 2, 30, "Australia/Sydney")).toISOString(),
        ).toBe("2024-10-05T16:30:00.000Z");
    });

    it("takes the first of a time that happened twice", () => {
        // New York, fall back 2024-11-03: 01:30 happened at 05:30Z and again at 06:30Z.
        expect(
            new Date(zonedToUtc({ y: 2024, m: 11, d: 3 }, 1, 30, "America/New_York")).toISOString(),
        ).toBe("2024-11-03T05:30:00.000Z");
    });

    it("handles zones with a half hour offset and no daylight saving", () => {
        expect(
            new Date(zonedToUtc({ y: 2024, m: 6, d: 1 }, 9, 0, "Asia/Kolkata")).toISOString(),
        ).toBe("2024-06-01T03:30:00.000Z");
    });
});

describe("daily windows", () => {
    const w = win({ startTime: "02:00", durationMin: 60 });
    it("is on from the start to the end, exclusive", () => {
        expect(isActive(w, utc("2024-05-01T01:59:59"))).toBe(false);
        expect(isActive(w, utc("2024-05-01T02:00:00"))).toBe(true);
        expect(isActive(w, utc("2024-05-01T02:59:59"))).toBe(true);
        expect(isActive(w, utc("2024-05-01T03:00:00"))).toBe(false);
        expect(isActive(w, utc("2024-05-02T02:30:00"))).toBe(true);
    });

    it("runs past midnight into the next day", () => {
        const late = win({ startTime: "23:30", durationMin: 120 });
        expect(isActive(late, utc("2024-05-01T23:45:00"))).toBe(true);
        expect(isActive(late, utc("2024-05-02T01:00:00"))).toBe(true);
        expect(isActive(late, utc("2024-05-02T01:30:00"))).toBe(false);
    });

    it("can be longer than a day", () => {
        const long = win({
            kind: "weekly",
            weekdays: [1],
            startTime: "00:00",
            durationMin: 3 * 1440,
        });
        // Monday 2024-05-06 to Thursday 2024-05-09.
        expect(isActive(long, utc("2024-05-08T12:00:00"))).toBe(true);
        expect(isActive(long, utc("2024-05-09T00:00:00"))).toBe(false);
    });

    it("keeps the local clock across daylight saving: 02:00 in Berlin is 01:00Z in winter and 00:00Z in summer", () => {
        const berlin = win({ timezone: "Europe/Berlin", startTime: "02:00", durationMin: 30 });
        expect(isActive(berlin, utc("2024-01-10T00:30:00"))).toBe(false);
        expect(isActive(berlin, utc("2024-01-10T01:15:00"))).toBe(true);
        expect(isActive(berlin, utc("2024-07-10T00:15:00"))).toBe(true);
        expect(isActive(berlin, utc("2024-07-10T01:15:00"))).toBe(false);
    });

    it("lasts its real length on the day the clocks change", () => {
        // 00:30 for 3 hours in New York on the spring forward day 2024-03-10: 05:30Z to 08:30Z, which the wall clock reads as 00:30 to 04:30.
        const ny = win({ timezone: "America/New_York", startTime: "00:30", durationMin: 180 });
        const [o] = occurrences(ny, utc("2024-03-10T00:00:00"), utc("2024-03-10T12:00:00"));
        expect([o!.startsAt, o!.endsAt]).toEqual([
            utc("2024-03-10T05:30:00"),
            utc("2024-03-10T08:30:00"),
        ]);
    });

    it("starts once on the day the clocks go back, and every day around it", () => {
        const ny = win({ timezone: "America/New_York", startTime: "01:30", durationMin: 30 });
        const runs = occurrences(ny, utc("2024-11-02T00:00:00"), utc("2024-11-05T00:00:00"));
        expect(runs.map((r) => new Date(r.startsAt).toISOString())).toEqual([
            "2024-11-02T05:30:00.000Z",
            "2024-11-03T05:30:00.000Z",
            "2024-11-04T06:30:00.000Z",
        ]);
    });

    it("is on in the zone's own day, not UTC's", () => {
        // 23:00 in Los Angeles on 2024-05-01 is 06:00Z on 2024-05-02.
        const la = win({ timezone: "America/Los_Angeles", startTime: "23:00", durationMin: 60 });
        expect(isActive(la, utc("2024-05-02T06:30:00"))).toBe(true);
        expect(isActive(la, utc("2024-05-01T23:30:00"))).toBe(false);
    });
});

describe("weekly windows", () => {
    // 2024-05-05 is a Sunday.
    const w = win({ kind: "weekly", weekdays: [0, 3], startTime: "10:00", durationMin: 120 });
    it("is on only on its weekdays", () => {
        expect(isActive(w, utc("2024-05-05T11:00:00"))).toBe(true);
        expect(isActive(w, utc("2024-05-06T11:00:00"))).toBe(false);
        expect(isActive(w, utc("2024-05-08T11:00:00"))).toBe(true);
    });

    it("reads the weekday in the window's zone", () => {
        // Sunday 23:00 in Auckland (UTC+12 in May) is Sunday 11:00Z.
        const nz = win({
            kind: "weekly",
            weekdays: [0],
            timezone: "Pacific/Auckland",
            startTime: "23:00",
            durationMin: 60,
        });
        expect(isActive(nz, utc("2024-05-05T11:30:00"))).toBe(true);
        // The same instant is Saturday in UTC, and it still counts.
        expect(isActive(nz, utc("2024-05-04T11:30:00"))).toBe(false);
    });

    it("a window that began on Saturday night is still on early Sunday", () => {
        const night = win({ kind: "weekly", weekdays: [6], startTime: "23:00", durationMin: 180 });
        expect(isActive(night, utc("2024-05-05T01:00:00"))).toBe(true);
        expect(isActive(night, utc("2024-05-05T02:00:00"))).toBe(false);
    });
});

describe("monthly windows", () => {
    it("is on on its days", () => {
        const w = win({ kind: "monthly", monthDays: [1, 15], startTime: "04:00", durationMin: 60 });
        expect(isActive(w, utc("2024-05-15T04:30:00"))).toBe(true);
        expect(isActive(w, utc("2024-05-14T04:30:00"))).toBe(false);
    });

    it("puts a day the month lacks on its last day", () => {
        const w = win({ kind: "monthly", monthDays: [31], startTime: "04:00", durationMin: 60 });
        expect(isActive(w, utc("2024-04-30T04:30:00"))).toBe(true);
        expect(isActive(w, utc("2024-04-29T04:30:00"))).toBe(false);
        expect(isActive(w, utc("2024-02-29T04:30:00"))).toBe(true);
        expect(isActive(w, utc("2023-02-28T04:30:00"))).toBe(true);
        expect(isActive(w, utc("2024-05-31T04:30:00"))).toBe(true);
        expect(isActive(w, utc("2024-05-30T04:30:00"))).toBe(false);
    });

    it("runs over the end of a month into the next", () => {
        const w = win({ kind: "monthly", monthDays: [31], startTime: "23:00", durationMin: 240 });
        expect(isActive(w, utc("2024-06-01T03:30:00"))).toBe(false);
        expect(isActive(w, utc("2024-05-31T23:30:00"))).toBe(true);
        expect(isActive(w, utc("2024-06-01T02:30:00"))).toBe(true);
    });
});

describe("active dates, the switch and the other kinds", () => {
    it("runs only between its dates, in its own zone, inclusive", () => {
        const w = win({ activeFrom: "2024-05-10", activeUntil: "2024-05-12" });
        expect(isActive(w, utc("2024-05-09T02:30:00"))).toBe(false);
        expect(isActive(w, utc("2024-05-10T02:30:00"))).toBe(true);
        expect(isActive(w, utc("2024-05-12T02:30:00"))).toBe(true);
        expect(isActive(w, utc("2024-05-13T02:30:00"))).toBe(false);
    });

    it("is skipped while switched off, whatever its kind", () => {
        expect(isActive(win({ active: false }), utc("2024-05-01T02:30:00"))).toBe(false);
        expect(
            isActive({ ...win({ kind: "once" }), startsAt: 0, endsAt: 10, active: false }, 5),
        ).toBe(false);
    });

    it("a manual window is on while its switch is", () => {
        expect(isActive(win({ kind: "manual" }), 123)).toBe(true);
        expect(isActive(win({ kind: "manual", active: false }), 123)).toBe(false);
    });

    it("a window without a kind is a one-off start and end", () => {
        const once: Window = { startsAt: 100, endsAt: 200, monitorIds: ["a"] };
        expect([99, 100, 199, 200].map((t) => isActive(once, t))).toEqual([
            false,
            true,
            true,
            false,
        ]);
    });

    it("inMaintenance names the monitor", () => {
        const w = win({});
        expect(inMaintenance([w], "m", utc("2024-05-01T02:30:00"))).toBe(true);
        expect(inMaintenance([w], "other", utc("2024-05-01T02:30:00"))).toBe(false);
    });
});

describe("what to announce and what changed", () => {
    it("announces the run on now, or the next one", () => {
        const w = win({ kind: "weekly", weekdays: [0], startTime: "10:00", durationMin: 60 });
        expect(currentOrNext(w, utc("2024-05-05T10:30:00"))).toEqual({
            startsAt: utc("2024-05-05T10:00:00"),
            endsAt: utc("2024-05-05T11:00:00"),
        });
        expect(currentOrNext(w, utc("2024-05-05T12:00:00"))).toEqual({
            startsAt: utc("2024-05-12T10:00:00"),
            endsAt: utc("2024-05-12T11:00:00"),
        });
        expect(currentOrNext({ ...w, active: false }, utc("2024-05-05T12:00:00"))).toBeNull();
        expect(
            currentOrNext({ ...w, activeUntil: "2024-05-06" }, utc("2024-05-07T00:00:00")),
        ).toBeNull();
    });

    it("an elapsed one-off has nothing to announce", () => {
        expect(currentOrNext({ startsAt: 1, endsAt: 2, monitorIds: [] }, 5)).toBeNull();
    });

    it("lists each start and end in a range", () => {
        const w = win({ startTime: "02:00", durationMin: 60 });
        expect(transitions(w, utc("2024-05-01T00:00:00"), utc("2024-05-02T02:30:00"))).toEqual([
            { at: utc("2024-05-01T02:00:00"), event: "maintenance_started" },
            { at: utc("2024-05-01T03:00:00"), event: "maintenance_ended" },
            { at: utc("2024-05-02T02:00:00"), event: "maintenance_started" },
        ]);
    });

    it("does not walk years of history for a repeating window", () => {
        const runs = transitions(win({}), 0, utc("2024-05-01T00:00:00"));
        expect(runs.length).toBeLessThan(200);
    });
});

describe("validation", () => {
    it("accepts a good window and names what is wrong with a bad one", () => {
        const ok = win({ kind: "weekly", weekdays: [1], timezone: "Europe/Berlin" });
        expect(windowProblem(ok)).toBeNull();
        expect(windowProblem({ ...ok, startTime: "25:00" })).toMatch(/HH:MM/);
        expect(windowProblem({ ...ok, startTime: "2:00" })).toMatch(/HH:MM/);
        expect(windowProblem({ ...ok, durationMin: 0 })).toMatch(/Duration/);
        expect(windowProblem({ ...ok, durationMin: 8 * 1440 })).toMatch(/Duration/);
        expect(windowProblem({ ...ok, timezone: "Mars/Olympus" })).toMatch(/zone/);
        expect(windowProblem({ ...ok, weekdays: [] })).toMatch(/weekday/);
        expect(windowProblem({ ...ok, weekdays: [7] })).toMatch(/weekday/);
        expect(windowProblem({ ...ok, kind: "monthly", monthDays: [] })).toMatch(
            /day of the month/,
        );
        expect(windowProblem({ ...ok, kind: "monthly", monthDays: [32] })).toMatch(
            /day of the month/,
        );
        expect(windowProblem({ ...ok, activeFrom: "2024-02-30" })).toMatch(/YYYY-MM-DD/);
        expect(
            windowProblem({ ...ok, activeFrom: "2024-05-02", activeUntil: "2024-05-01" }),
        ).toMatch(/before/);
        expect(windowProblem({ startsAt: 5, endsAt: 5, monitorIds: [] })).toMatch(/end after/);
        expect(windowProblem(win({ kind: "manual" }))).toBeNull();
    });

    it("knows IANA zones and not other names", () => {
        expect(validTimezone("Europe/Berlin")).toBe(true);
        expect(validTimezone("UTC")).toBe(true);
        expect(validTimezone("Mars/Olympus")).toBe(false);
        expect(validTimezone("")).toBe(false);
    });
});

describe.skipIf(!hasDatabase)("a repeating window in a running app", () => {
    const setup = async () => {
        const x = await open();
        const a = await x.signUp();
        const m = await x.addMonitor(a, { retries: 0 });
        return { x, a, m };
    };
    /** A daily window that is on right now, whatever the time is: it started an hour ago and lasts two. */
    const aroundNow = (m: { id: string }, extra: Record<string, unknown> = {}) => {
        const start = new Date(Date.now() - HOUR);
        return {
            title: "Nightly backup",
            kind: "daily",
            startTime: `${String(start.getUTCHours()).padStart(2, "0")}:${String(start.getUTCMinutes()).padStart(2, "0")}`,
            durationMin: 120,
            timezone: "UTC",
            monitorIds: [m.id],
            ...extra,
        };
    };

    it("silences a failing monitor: no incident, no alert, and the monitor reads as in maintenance", async () => {
        const { x, a, m } = await setup();
        const slack = await a.call("/api/uptime/channel", {
            name: "s",
            kind: "slack",
            config: { url: "https://hooks.test/s" },
        });
        await crudOf(a, "monitor").update(m.id, { channelIds: [slack.id] });
        await a.call("/api/uptime/maintenance", aroundNow(m));
        x.world.down.add("https://site.test/");
        await a.call("/api/uptime/check", { id: m.id });
        await x.settle();
        expect(x.notifier.sent).toEqual([]);
        expect((await a.call("/api/uptime/overview")).monitors[0]).toMatchObject({
            maintenance: true,
            state: "pending",
        });
    });

    it("lets the monitor alert when the window is switched off, and again on", async () => {
        const { x, a, m } = await setup();
        const made = await a.call("/api/uptime/maintenance", aroundNow(m));
        expect((await a.call("/api/uptime/overview")).monitors[0].maintenance).toBe(true);
        await crudOf(a, "maintenance").update(made.id, { active: false });
        expect((await a.call("/api/uptime/overview")).monitors[0].maintenance).toBe(false);
        await crudOf(a, "maintenance").update(made.id, { active: true });
        expect((await a.call("/api/uptime/overview")).monitors[0].maintenance).toBe(true);
        void x;
    });

    it("a manual window is the switch", async () => {
        const { a, m } = await setup();
        const made = await a.call("/api/uptime/maintenance", {
            title: "Hand",
            kind: "manual",
            monitorIds: [m.id],
        });
        expect((await a.call("/api/uptime/overview")).monitors[0].maintenance).toBe(true);
        expect(made.activatedAt).toBeGreaterThan(0);
        await crudOf(a, "maintenance").update(made.id, { active: false });
        expect((await a.call("/api/uptime/overview")).monitors[0].maintenance).toBe(false);
    });

    it("refuses a window that cannot run", async () => {
        const { a, m } = await setup();
        const bad = async (extra: Record<string, unknown>) =>
            (await a.raw("/api/uptime/maintenance", aroundNow(m, extra))).status;
        expect(await bad({ timezone: "Mars/Olympus" })).toBe(400);
        expect(await bad({ startTime: "9am" })).toBe(400);
        expect(await bad({ kind: "weekly", weekdays: [] })).toBe(400);
        expect(await bad({ kind: "monthly", monthDays: [] })).toBe(400);
        expect(await bad({ activeFrom: "2024-05-02", activeUntil: "2024-05-01" })).toBe(400);
        expect(await bad({ kind: "once", startsAt: 5, endsAt: 4 })).toBe(400);
        expect(await bad({})).toBe(200);
        // An update is checked against what is saved.
        const [row] = (await a.call("/api/uptime/maintenance/query", {})).items;
        expect((await crudOf(a, "maintenance").update(row.id, { kind: "weekly" })).status).toBe(
            400,
        );
    });

    it("is announced on the public page as its current run, and shows up in the changes", async () => {
        const { x, a, m } = await setup();
        await a.call("/api/uptime/maintenance", aroundNow(m));
        await a.call("/api/uptime/status-page", {
            slug: "acme",
            title: "Acme",
            groups: [{ name: "All", monitorIds: [m.id] }],
        });
        const body = (await (
            await x.send("/api/uptime/public-status?slug=acme", "GET")
        ).json()) as any;
        expect(body.maintenance).toEqual([
            { title: "Nightly backup", startsAt: expect.any(Number), endsAt: expect.any(Number) },
        ]);
        expect(body.maintenance[0].endsAt - body.maintenance[0].startsAt).toBe(2 * HOUR);
        // The run began an hour ago, so a feed from two hours ago has its start (and the earlier day's end is long past).
        const changes = await Effect.runPromise(
            createQueries(x.db).changes(a.orgId, Date.now() - 2 * HOUR),
        );
        expect(changes.map((c) => [c.event, c.monitor, c.detail])).toEqual([
            ["maintenance_started", "site", "Nightly backup"],
        ]);
    });
});
