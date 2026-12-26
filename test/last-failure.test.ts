import { describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { Html } from "foldkit";
import type { LastFailure } from "../src/last-failure";
import { Notifier, NotifyFailed, type Notice } from "../src/notify";
import { channels, notificationLog, outbox } from "../src/schema";
import { Message, SESSION, emptyModel, update, type ModelType } from "../web/app";
import { AppRoute } from "../web/route";
import type { Channel, Location } from "../web/schemas";
import { notifications } from "../web/view/admin";
import { home } from "../web/view/dashboard";
import { settingsPage } from "../web/view/settings";
import { describeDatabase } from "./db";
import { crudOf, open, type Account } from "./helpers";

type Opened = Awaited<ReturnType<typeof open>>;
type Answer = (notice: Notice, target: string) => Promise<NotifyFailed | null>;

const boom = (permanent = false) => new NotifyFailed({ reason: "boom", permanent });

const setup = async (options: Parameters<typeof open>[0] = {}) => {
    const box: { tries: number; answer: Answer } = { tries: 0, answer: async () => boom() };
    const x = await open({
        notifier: Layer.succeed(Notifier, {
            send: ({ config }, notice) =>
                Effect.flatMap(
                    Effect.promise(() => {
                        box.tries++;
                        return box.answer(notice, config.url ?? config.urls ?? config.email!);
                    }),
                    (failed) => (failed ? Effect.fail(failed) : Effect.void),
                ),
        }),
        ...options,
    });
    const a = await x.signUp();
    return { x, a, box };
};
const hook = async (a: Account, name: string): Promise<string> =>
    (
        await a.call("/api/uptime/channel", {
            name,
            kind: "webhook",
            config: { url: `https://hooks.test/${name}` },
        })
    ).id;
const failureOf = async (x: Opened, id: string): Promise<LastFailure | null> =>
    (await x.db.select().from(channels).where(eq(channels.id, id)))[0].lastFailure;
const monitorOn = async (x: Opened, a: Account, channelIds: string[]) => {
    const { id } = await x.addMonitor(a, { retries: 0, channelIds });
    return {
        id,
        turn: async (state: "down" | "up") => {
            if (state === "down") x.world.down.add("https://site.test/");
            else x.world.down.clear();
            await a.call("/api/uptime/check", { id });
        },
    };
};
const old: LastFailure = { at: 1, reason: "old", monitor: { id: "m", name: "m" }, location: null };

describeDatabase("the last alert a channel could not deliver", () => {
    it("is kept when an alert is given up, for that channel only, and goes when an alert gets through", async () => {
        const { x, a, box } = await setup();
        const [bad, good] = [await hook(a, "bad"), await hook(a, "good")];
        const m = await monitorOn(x, a, [bad, good]);
        box.answer = async (_, target) => (target.endsWith("bad") ? boom() : null);
        const before = Date.now();
        await m.turn("down");
        await x.settle();
        const kept = {
            reason: "boom, for an hour",
            monitor: { id: m.id, name: "site" },
            location: null,
        };
        const listed = Object.fromEntries(
            (await crudOf(a, "channel").list()).map((c) => [c.name, c.lastFailure]),
        );
        expect(listed).toMatchObject({ bad: kept, good: null });
        expect(listed.bad.at).toBeGreaterThanOrEqual(before);

        const key = await a.call("/api/auth/api-key/create", {
            name: "ci",
            organizationId: a.orgId,
        });
        const answer = await x.send(
            "/mcp",
            "POST",
            {
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name: "list_channels", arguments: {} },
            },
            { accept: "application/json, text/event-stream", "x-api-key": key.key },
        );
        const { result } = (await answer.json()) as any;
        const told = JSON.parse(result.content[0].text).channels.find((c: any) => c.id === bad);
        expect(told.lastFailure).toEqual({ ...kept, at: new Date(listed.bad.at).toISOString() });

        box.answer = async () => null;
        await m.turn("up");
        await x.settle();
        expect(await failureOf(x, bad)).toBeNull();
    });

    it("is not kept for a hiccup, and shown once the channel has failed for two minutes", async () => {
        const { x, a, box } = await setup();
        const id = await hook(a, "ops");
        const seen: unknown[] = [];
        box.answer = async () => {
            seen.push(await failureOf(x, id));
            return box.tries < 5 ? boom() : null;
        };
        await (await monitorOn(x, a, [id])).turn("down");
        // The tries are 0, 59, 119, 129 and 189 seconds after the first.
        await x.app.events!.drain();
        for (const seconds of [59, 60, 10, 60]) await x.later(seconds * 1000);
        expect(seen).toEqual([null, null, null, null, expect.objectContaining({ reason: "boom" })]);
        expect(await failureOf(x, id)).toBeNull();
    });

    it("is kept after the first try when the refusal is final", async () => {
        const { x, a, box } = await setup();
        const id = await hook(a, "ops");
        const seen: unknown[] = [];
        box.answer = async () => {
            seen.push(await failureOf(x, id));
            return boom(true);
        };
        await (await monitorOn(x, a, [id])).turn("down");
        await x.settle();
        expect(seen[0]).toBeNull();
        expect(seen[1]).toMatchObject({ reason: "boom" });
    });

    it("goes with a test that works, stays with one that fails, and nobody can write it", async () => {
        const { x, a, box } = await setup();
        const id = await hook(a, "ops");
        await a.call("/api/uptime/test-channel", { id });
        expect(await failureOf(x, id)).toBeNull();

        await x.db.update(channels).set({ lastFailure: old }).where(eq(channels.id, id));
        await a.call("/api/uptime/test-channel", { id });
        expect(await failureOf(x, id)).toEqual(old);
        expect((await crudOf(a, "channel").update(id, { lastFailure: null })).status).toBe(400);
        expect((await crudOf(a, "channel").update(id, { name: "renamed" })).status).toBe(200);
        expect(await failureOf(x, id)).toEqual(old);

        box.answer = async () => null;
        await a.call("/api/uptime/test-channel", { id });
        expect(await failureOf(x, id)).toBeNull();
    });

    it("says nothing about settings that were changed while the alert was on its way", async () => {
        const { x, a, box } = await setup();
        const id = await hook(a, "ops");
        const m = await monitorOn(x, a, [id]);
        const move = (to: string) =>
            crudOf(a, "channel").update(id, { config: { url: `https://hooks.test/${to}` } });
        box.answer = async () => {
            await move(`moved-${box.tries}`);
            return boom();
        };
        await m.turn("down");
        await x.settle();
        expect(box.tries).toBeGreaterThan(2);
        expect(await failureOf(x, id)).toBeNull();

        await x.db.update(channels).set({ lastFailure: old }).where(eq(channels.id, id));
        box.answer = async () => {
            await move("broken");
            return null;
        };
        await m.turn("up");
        await x.settle();
        expect(await failureOf(x, id)).toEqual(old);
    });

    it("does not go when a retry for another channel skips this one", async () => {
        const { x, a, box } = await setup();
        const [told, bad] = [await hook(a, "told"), await hook(a, "bad")];
        let tries = 0;
        box.answer = async (_, target) => {
            if (target.endsWith("told")) return null;
            if (++tries === 2)
                await x.db.update(channels).set({ lastFailure: old }).where(eq(channels.id, told));
            return boom();
        };
        await (await monitorOn(x, a, [told, bad])).turn("down");
        await x.settle();
        expect(tries).toBeGreaterThan(2);
        expect(await failureOf(x, told)).toEqual(old);
    });

    it("names the Apprise URLs that failed by their place in the list, never by address", async () => {
        const { x, a, box } = await setup();
        const urls = Array.from({ length: 7 }, (_, i) => `json://SECRET-${i + 1}`);
        const { id } = await a.call("/api/uptime/channel", {
            name: "ops",
            kind: "apprise",
            config: { server: "https://apprise.test", urls: urls.join("\n") },
        });
        box.answer = async (_, target) => (/[27]$/.test(target) ? boom() : null);
        const m = await monitorOn(x, a, [id]);
        await m.turn("down");
        await x.settle();
        expect((await failureOf(x, id))!.reason).toBe("URL 2: boom; URL 7: boom");
        // The recovery reaches all but the second URL, which gets it on the next try.
        const seen: unknown[] = [];
        box.answer = async (_, target) => {
            if (!target.endsWith("2")) return null;
            seen.push((await failureOf(x, id))?.reason);
            return seen.length === 1 ? boom() : null;
        };
        await m.turn("up");
        await x.settle();
        expect(seen).toEqual(Array(2).fill("URL 2: boom; URL 7: boom"));
        expect(await failureOf(x, id)).toBeNull();
    });

    it("does not cut off the alert to another channel when it cannot be saved", async () => {
        const { x, a, box } = await setup();
        const [bad, slow] = [await hook(a, "bad"), await hook(a, "slow")];
        let arrived = false;
        box.answer = async (_, target) => {
            if (target.endsWith("bad")) return boom(true);
            await Bun.sleep(200);
            arrived = true;
            return null;
        };
        const m = await monitorOn(x, a, [bad, slow]);
        await x.db.execute(
            "ALTER TABLE channels ADD CONSTRAINT refuse_failures CHECK (last_failure IS NULL)",
        );
        try {
            await m.turn("down");
            await x.app.events!.drain();
        } finally {
            await x.db.execute("ALTER TABLE channels DROP CONSTRAINT refuse_failures");
        }
        const told = (await x.rows(notificationLog)) as { channelId: string }[];
        expect(arrived).toBe(true);
        expect(told.filter((r) => r.channelId !== "subscribers").map((r) => r.channelId)).toEqual([
            slow,
        ]);
        expect(await failureOf(x, bad)).toBeNull();
    });

    it("does not turn a test that arrived into an error when it cannot be cleared", async () => {
        const { x, a, box } = await setup();
        const id = await hook(a, "ops");
        await x.db.update(channels).set({ lastFailure: old }).where(eq(channels.id, id));
        box.answer = async () => null;
        await x.db.execute(
            "ALTER TABLE channels ADD CONSTRAINT keep_failures CHECK (last_failure IS NOT NULL)",
        );
        try {
            const answer = await a.call("/api/uptime/test-channel", { id });
            expect(answer).toEqual({ ok: true, error: null });
        } finally {
            await x.db.execute("ALTER TABLE channels DROP CONSTRAINT keep_failures");
        }
    });

    it("is kept when the last try is cut off, for each channel but one told before", async () => {
        const { x, a, box } = await setup({
            dispatch: { timer: false, maxBackoffMs: 1, claimTimeoutMs: 1500 },
        });
        const ids = [];
        for (let i = 0; i < 9; i++) ids.push(await hook(a, `c${i}`));
        box.answer = () => new Promise(() => {});
        await (await monitorOn(x, a, ids)).turn("down");
        const [due] = await x.db
            .update(outbox)
            .set({ attempts: 7 })
            .where(eq(outbox.listener, "notify"))
            .returning({ id: outbox.id });
        const [told] = ids.splice(4, 1);
        await x.db.insert(notificationLog).values({
            id: `${due.id}:${told}`,
            channelId: told,
            monitorId: "",
            event: "",
        });
        await x.app.events!.drain();
        // None of them holds up another.
        expect(box.tries).toBe(8);
        for (const id of ids)
            expect((await failureOf(x, id))!.reason).toBe("the last try did not finish");
        expect(await failureOf(x, told)).toBeNull();
    });
});

const channel = (id: string, lastFailure: LastFailure | null): Channel => ({
    id,
    name: `Channel ${id}`,
    kind: "slack",
    config: {},
    sendOnRecovery: true,
    lastFailure,
});
const place = (id: string, lastFailure: LastFailure | null): Location => ({
    id,
    name: `Place ${id}`,
    builtin: false,
    status: "offline",
    lastSeenAt: 1,
    channelId: null,
    lastFailure,
    monitors: 0,
});
const page = (role: string, list: Channel[], route: AppRoute = AppRoute.Home()): ModelType => ({
    ...emptyModel(route, 0),
    session: SESSION.SignedIn,
    adminLoaded: true,
    workspace: {
        org: { id: "o", name: "Acme" },
        role,
        orgs: [],
        members: [],
        invitations: [],
    } as never,
    channels: list,
});
const names = (r: { commands?: readonly { name: string }[] }) =>
    r.commands?.map((c) => c.name) ?? [];

describe("a failed alert in the app", () => {
    const drawn = (m: ModelType) => JSON.stringify(home(Html.inertHtml as never, m));

    it("is said once above the monitors, to owners and admins, with a link to the channel", () => {
        for (const role of ["owner", "admin"]) {
            const one = drawn(page(role, [channel("a", null), channel("b", old)]));
            expect(one).toContain("The channel “Channel b” could not deliver an alert");
            expect(one).toContain("/notifications#channel-b");
            const two = drawn(page(role, [channel("a", old), channel("b", old)]));
            expect(two).toContain("2 channels could not deliver an alert");
            expect(two).not.toContain("Channel b");
        }
        expect(drawn(page("member", [channel("b", old)]))).not.toContain("could not deliver");
        expect(drawn(page("owner", [channel("a", null)]))).not.toContain("could not deliver");
    });

    it("counts the owners' mail about a location in the same line", () => {
        const all = (channels: Channel[], locations: Location[], role = "owner") =>
            drawn({ ...page(role, channels), locations });
        const one = all([], [place("a", null), place("b", old)]);
        expect(one).toContain("the owners about the location “Place b” was not delivered");
        expect(one).toContain("/settings/locations#location-b");
        expect(all([], [place("a", old), place("b", old)])).toContain(
            "Not every owner got the mails about 2 locations",
        );
        const both = all([channel("a", old)], [place("b", old)]);
        expect(both).toContain("Not every alert was delivered: 1 channel and 1 location");
        expect(both).toContain("/notifications#channel-a");
        expect(all([], [place("b", old)], "member")).not.toContain("not delivered");
        expect(all([], [place("a", null)])).not.toContain("not delivered");
    });

    it("is on the location, and is asked for again after a test mail that worked", () => {
        const at = AppRoute.Settings({ tab: "locations" });
        const m = { ...page("owner", [], at), locations: [place("a", null), place("b", old)] };
        const list = JSON.stringify(settingsPage(Html.inertHtml as never, m));
        expect(list.match(/Mail to the owners about Place b not delivered on/g)).toHaveLength(1);
        expect(list).toContain(": old. Fix it, then choose Send test mail.");
        const some = { ...m, locations: [place("b", { ...old, partly: true })] };
        const partly = JSON.stringify(settingsPage(Html.inertHtml as never, some));
        expect(partly).toContain("Not every owner got the mail about Place b on");
        expect(partly).not.toContain("not delivered");
        const unset = { ...m, workspace: { ...m.workspace!, mail: false } };
        const silent = JSON.stringify(settingsPage(Html.inertHtml as never, unset));
        expect(silent).toContain("no working mail server is set up. Choose a channel");
        expect(silent).not.toContain("the owners by mail");
        // Only owners and admins have the menu with the test.
        const seen = { ...page("member", [], at), locations: m.locations };
        const plain = JSON.stringify(settingsPage(Html.inertHtml as never, seen));
        expect(plain).toContain(": old.");
        expect(plain).not.toContain("Send test mail");
        // Its result was about the owners' mail, and a channel is told now.
        const moved = { ...place("b", null), channelId: "c" };
        const now = {
            ...page("owner", [channel("c", null)], at),
            locations: [moved],
            tests: { b: "refused" },
        };
        expect(JSON.stringify(settingsPage(Html.inertHtml as never, now))).not.toContain("refused");
        const asked = update(m, Message.ClickedTestLocationMail({ id: "b" }));
        expect(names(asked)).toEqual(["TestLocationMail"]);
        const done = update(m, Message.SucceededTestChannel({ id: "b", ok: true, error: null }));
        expect(names(done)).toEqual(["LoadLocations"]);
        const home = { ...page("owner", []), locations: m.locations };
        expect(names(update(home, Message.Ticked({ now: 1 })))).toContain("LoadLocations");
    });

    it("is on the channel, with the monitor and the reason", () => {
        const at = AppRoute.Notifications();
        const list = JSON.stringify(
            notifications(
                Html.inertHtml as never,
                page("member", [channel("a", null), channel("b", old)], at),
            ),
        );
        expect(list.match(/not delivered/g)).toHaveLength(1);
        expect(list).toContain("Alert for m not delivered on");
        expect(list).toContain(": old.");
    });

    it("shows up on an open page by itself, and leaves the rest of the channel alone", () => {
        const m = page("owner", [channel("a", null)]);
        const tick = (model: ModelType) => names(update(model, Message.Ticked({ now: 1 })));
        expect(tick(m)).toContain("LoadChannels");
        expect(tick({ ...m, channels: [] })).not.toContain("LoadChannels");
        expect(tick(page("member", m.channels as Channel[]))).not.toContain("LoadChannels");
        const late = { ...channel("a", old), name: "before the save" };
        const next = update(m, Message.LoadedChannels({ channels: [late] })).model;
        expect(next.channels).toEqual([channel("a", old)]);
    });

    it("is asked for again after a test that worked", () => {
        const m = page("owner", [channel("a", old)], AppRoute.Notifications());
        const tested = (ok: boolean) =>
            names(update(m, Message.SucceededTestChannel({ id: "a", ok, error: null })));
        expect(tested(true)).toEqual(["LoadChannels"]);
        expect(tested(false)).toEqual([]);
    });
});
