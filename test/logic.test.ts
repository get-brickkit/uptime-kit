import { describe, expect, it } from "bun:test";
import {
    DAY_MS,
    inMaintenance,
    isDue,
    lastDays,
    nextState,
    pickOrg,
    redactUrl,
    uptimePct,
} from "../src/logic";

const monitor = {
    paused: false,
    intervalSec: 60,
    state: "up" as const,
    failures: 0,
    lastCheckedAt: 1_000_000 as number | null,
};

describe("isDue", () => {
    it("is due once its interval has passed, and never before", () => {
        expect(isDue(monitor, 1_000_000 + 59_999)).toBe(false);
        expect(isDue(monitor, 1_000_000 + 60_000)).toBe(true);
    });
    it("is due at once when it was never checked", () => {
        expect(isDue({ ...monitor, lastCheckedAt: null }, 5)).toBe(true);
    });
    it("is never due while paused", () => {
        expect(isDue({ ...monitor, paused: true, lastCheckedAt: null }, 9e12)).toBe(false);
    });
    it("looks again after 20 seconds at a monitor that failed but is not down yet", () => {
        const failing = { ...monitor, failures: 1 };
        expect(isDue(failing, 1_000_000 + 19_999)).toBe(false);
        expect(isDue(failing, 1_000_000 + 20_000)).toBe(true);
        // Once down it goes back to its own interval.
        expect(isDue({ ...failing, state: "down" }, 1_000_000 + 20_000)).toBe(false);
    });
});

describe("nextState", () => {
    const base = { state: "up" as const, failures: 0, retries: 2 };
    it("tolerates its retries, then goes down once, and reports the transition once", () => {
        const one = nextState(base, false, false);
        expect(one).toEqual({ state: "up", failures: 1, transition: null });
        const two = nextState({ ...base, ...one }, false, false);
        expect(two).toEqual({ state: "up", failures: 2, transition: null });
        const three = nextState({ ...base, ...two }, false, false);
        expect(three).toEqual({ state: "down", failures: 3, transition: "down" });
        expect(nextState({ ...base, ...three }, false, false).transition).toBeNull();
    });
    it("comes back up with a transition only from down", () => {
        expect(nextState({ ...base, state: "down", failures: 3 }, true, false)).toEqual({
            state: "up",
            failures: 0,
            transition: "up",
        });
        expect(nextState({ ...base, state: "pending" }, true, false).transition).toBeNull();
        expect(nextState({ ...base, failures: 2 }, true, false)).toMatchObject({ failures: 0 });
    });
    it("goes down at once with no retries, even on the first check", () => {
        expect(nextState({ state: "pending", failures: 0, retries: 0 }, false, false)).toEqual({
            state: "down",
            failures: 1,
            transition: "down",
        });
    });
    it("changes nothing during maintenance", () => {
        expect(nextState({ ...base, state: "down", failures: 5 }, true, true)).toEqual({
            state: "down",
            failures: 5,
            transition: null,
        });
        expect(nextState({ ...base, retries: 0 }, false, true).transition).toBeNull();
    });
});

describe("uptimePct", () => {
    it("rounds to two decimals and has no value without checks", () => {
        expect(uptimePct(1, 3)).toBe(33.33);
        expect(uptimePct(2, 3)).toBe(66.67);
        expect(uptimePct(5, 5)).toBe(100);
        expect(uptimePct(0, 0)).toBeNull();
    });
});

describe("lastDays", () => {
    it("lists UTC days oldest first, ending today", () => {
        const now = Date.UTC(2026, 10, 23, 12);
        expect(lastDays(now, 3)).toEqual(["2026-11-21", "2026-11-22", "2026-11-23"]);
        expect(lastDays(now, 90)).toHaveLength(90);
        expect(lastDays(now + DAY_MS, 1)).toEqual(["2026-11-24"]);
    });
});

describe("redactUrl", () => {
    it("hides credentials, the query string and the fragment", () => {
        const shown = redactUrl("https://user:pw@host.test:8443/a/b?token=abc&x=1#frag");
        expect(shown).toBe("https://host.test:8443/a/b");
        for (const secret of ["user", "pw", "token", "abc", "frag"])
            expect(shown).not.toContain(secret);
    });
    it("keeps a plain URL, and can hide the path too", () => {
        expect(redactUrl("https://host.test/health")).toBe("https://host.test/health");
        expect(redactUrl("https://hooks.test/services/T0/B0/SECRET?x=1", true)).toBe(
            "https://hooks.test/…",
        );
    });
    it("shows nothing for what is not a URL", () => {
        expect(redactUrl("not a url with secret")).toBe("");
    });
});

describe("inMaintenance", () => {
    const windows = [{ startsAt: 100, endsAt: 200, monitorIds: ["a"] }];
    it("covers its monitors from the start up to, not including, the end", () => {
        expect(inMaintenance(windows, "a", 99)).toBe(false);
        expect(inMaintenance(windows, "a", 100)).toBe(true);
        expect(inMaintenance(windows, "a", 199)).toBe(true);
        expect(inMaintenance(windows, "a", 200)).toBe(false);
        expect(inMaintenance(windows, "b", 150)).toBe(false);
    });
});

describe("pickOrg", () => {
    const memberships = [{ orgId: "own" }, { orgId: "team" }];
    it("keeps the session's choice while the caller belongs to it", () => {
        expect(pickOrg(memberships, "team")).toEqual({ orgId: "team" });
    });
    it("falls back to the oldest membership when the choice is unset or no longer theirs", () => {
        expect(pickOrg(memberships, null)).toEqual({ orgId: "own" });
        expect(pickOrg(memberships, "removed")).toEqual({ orgId: "own" });
    });
    it("is nothing for someone with no organization", () => {
        expect(pickOrg([], "team")).toBeUndefined();
    });
});
