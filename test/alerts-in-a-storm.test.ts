import { describe, expect, it } from "bun:test";
import { asc, eq, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";
import type { ChannelKind } from "../web/shared/channel-kinds";
import {
    Mailer,
    manyNotice,
    Notifier,
    notifierLayer,
    NotifyFailed,
    outgoing,
    type Mail,
    type Notice,
} from "../src/notify";
import { makePace, MOST_WAIT_MS, retryAfter } from "../src/pace";
import { channels, locations, monitors, notificationLog, outbox } from "../src/schema";
import { putBack, takeWaiting } from "../src/waiting-alerts";
import { describeDatabase, TEST_DATABASE_URL } from "./db";
import { fakeNet, open } from "./helpers";

const NOW = Date.UTC(2026, 11, 26, 3, 0, 0);
const SECOND = 1000;

describe("how long a refusal asks to wait", () => {
    it.each([
        ["seconds", "3", "", 3000],
        ["a date", "Sat, 26 Dec 2026 03:00:07 GMT", "", 7000],
        ["a date that is over", "Sat, 26 Dec 2026 02:00:00 GMT", "", 0],
        ["Discord", undefined, '{"message":"x","retry_after":0.65,"global":false}', 650],
        ["Telegram", undefined, '{"ok":false,"parameters":{"retry_after":35}}', 35_000],
        ["Matrix", undefined, '{"errcode":"M_LIMIT_EXCEEDED","retry_after_ms":2000}', 2000],
        ["the header before the body", "2", '{"retry_after":9}', 2000],
        ["nothing", undefined, "", undefined],
        ["nonsense", "soon", '{"retry_after":"x"}', undefined],
        ["less than nothing", "-5", '{"retry_after":-1}', undefined],
        ["no end", undefined, '{"retry_after":1e999}', undefined],
        ["another shape", undefined, "[null]", undefined],
    ])("%s", (_, header, body, wait) => {
        expect(retryAfter(header, body, NOW)).toBe(wait);
    });
});

/** What `Notifier` makes of the answer of a real server. */
const refusal = async (response: () => Response) => {
    const server = Bun.serve({ port: 0, fetch: response });
    const net = { resolve: async () => ["127.0.0.1"], allowed: () => true };
    const layer = notifierLayer(net).pipe(
        Layer.provide(Layer.succeed(Mailer, { send: () => Effect.void })),
    );
    const config = { url: `http://127.0.0.1:${server.port}/` };
    const notice = manyNotice({ down: ["a", "b"], unreadable: [], up: [] }, "", "", NOW);
    const failed = await Effect.runPromise(
        Effect.gen(function* () {
            return yield* (yield* Notifier).send({ kind: "slack", config }, notice);
        }).pipe(Effect.flip, Effect.provide(layer)),
    );
    server.stop(true);
    return failed.limited;
};

describe("a refusal over the network", () => {
    it("is read from the header and from the body", async () => {
        const headers = { "retry-after": "7" };
        expect(await refusal(() => new Response("x", { status: 429, headers }))).toEqual({
            waitMs: 7000,
        });
        expect(await refusal(() => Response.json({ retry_after: 1.5 }, { status: 429 }))).toEqual({
            waitMs: 1500,
        });
        expect(await refusal(() => new Response("x", { status: 500, headers }))).toBeUndefined();
    });

    it("counts also when its body cannot be read", async () => {
        const headers = { "retry-after": "7", "content-encoding": "gzip" };
        expect(await refusal(() => new Response("not gzip", { status: 429, headers }))).toEqual({
            waitMs: 7000,
        });
    });
});

describe("a refusal that never ends", () => {
    it("counts after two seconds", async () => {
        const headers = { "retry-after": "7" };
        const endless = () =>
            new Response(new ReadableStream({ start: (c) => c.enqueue("x") }), {
                status: 429,
                headers,
            });
        expect(await refusal(endless)).toEqual({ waitMs: 7000 });
    });
});

describe("the pace of one channel", () => {
    const people = (pace: ReturnType<typeof makePace>, now: number, waited = false) =>
        pace.begin("c", "people", waited, now);

    it("lets five go to people at once, and asks the first of the others after three seconds", () => {
        const pace = makePace();
        const begun = Array.from({ length: 8 }, () => people(pace, NOW));
        expect(begun).toEqual([null, null, null, null, null, NOW + 3000, NOW + 5025, NOW + 5050]);
        expect(pace.begin("another", "people", false, NOW)).toBeNull();
    });

    it("keeps out of Brick's slots with a channel that hangs, and trusts one that works", () => {
        const pace = makePace();
        const begin = () => pace.begin("c", "programs", false, NOW);
        const fill = () => {
            let count = 0;
            while (begin() === null) count++;
            return count;
        };
        expect(fill()).toBe(5);
        pace.done("c", "failed", NOW);
        for (let i = 0; i < 4; i++) pace.done("c", "failed", NOW);
        expect(fill()).toBe(1);
        pace.done("c", "sent", NOW);
        // Of the twenty in half a second, six have begun.
        expect(fill()).toBe(14);
    });

    it("waits as long as it is told, and never longer than five minutes", () => {
        const pace = makePace();
        const refuse = (limited: number | undefined, now: number) => {
            expect(people(pace, now)).toBeNull();
            const until = pace.done("c", { limited }, now);
            expect(people(pace, until - 1)).not.toBeNull();
            return until - now;
        };
        expect(refuse(7000, NOW)).toBe(7000);
        expect(refuse(0, NOW + 60 * SECOND)).toBe(1000);
        expect(refuse(1e15, NOW + 120 * SECOND)).toBe(MOST_WAIT_MS);
    });

    it("waits longer each time when it is not told, and forgets it after a success", () => {
        const pace = makePace();
        let now = NOW;
        const waits = Array.from({ length: 12 }, () => {
            expect(people(pace, now)).toBeNull();
            const until = pace.done("c", { limited: undefined }, now);
            const wait = until - now;
            now = until + 10 * SECOND;
            return wait / SECOND;
        });
        expect(waits).toEqual([1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300, 300]);
        people(pace, now);
        pace.done("c", "sent", now);
        people(pace, now);
        expect(pace.done("c", { limited: undefined }, now) - now).toBe(1000);
    });

    it("is quiet after a message about many, also when a single one ends meanwhile", () => {
        const pace = makePace();
        for (let i = 0; i < 2; i++) people(pace, NOW);
        pace.many("c");
        pace.done("c", "sent", NOW);
        expect(people(pace, NOW)).not.toBeNull();
        pace.done("c", "sent", NOW + SECOND, true);
        expect(people(pace, NOW + 10 * SECOND)).not.toBeNull();
        expect(people(pace, NOW + 11 * SECOND)).toBeNull();
    });

    it("keeps a longer wait that a service asked for while a message about many was on its way", () => {
        const pace = makePace();
        for (let i = 0; i < 2; i++) people(pace, NOW);
        pace.many("c");
        pace.done("c", { limited: 60_000 }, NOW);
        expect(pace.done("c", "sent", NOW + SECOND, true)).toBe(NOW + 60_000);
    });

    it("counts refusals of alerts that were on their way together once", () => {
        const pace = makePace();
        for (let i = 0; i < 5; i++) people(pace, NOW);
        const until = Array.from({ length: 5 }, () => pace.done("c", { limited: undefined }, NOW));
        expect(new Set(until)).toEqual(new Set([NOW + 1000]));
    });
});

describe("one message for many", () => {
    const names = (n: number, name = "shop") =>
        Array.from({ length: n }, (_, i) => `${name}-${i + 1}`);
    type Lists = Record<"down" | "unreadable" | "up", string[]>;
    const none: Lists = { down: [], unreadable: [], up: [] };
    const link = "https://status.example.com";
    const many = (lists: Partial<Lists>) => manyNotice({ ...none, ...lists }, link, "id", NOW);

    it("has the count, at most 20 names, and a link", () => {
        const { title, text, event } = many({ down: names(100) });
        expect([title, event]).toEqual(["[DOWN] 100 monitors", "monitor.down"]);
        expect(text).toBe(`100 monitors are down: ${names(20).join(", ")} and 80 more.\n${link}`);
        expect(many({ down: names(6) }).text).toContain("shop-4, shop-5 and shop-6.");
    });

    it("counts what is back up and what cannot be read apart", () => {
        const { title, text, event } = many({
            down: names(2),
            unreadable: ["GitHub"],
            up: names(7, "api"),
        });
        expect(title).toBe("[DOWN] 2 monitors, [NO ANSWER] 1 monitor, [UP] 7 monitors");
        expect(text.split("\n")).toEqual([
            "2 monitors are down: shop-1 and shop-2.",
            "1 status page cannot be read: GitHub.",
            "7 monitors are back up: api-1, api-2, api-3, api-4, api-5, api-6 and api-7.",
            link,
        ]);
        expect(event).toBe("monitor.down");
        expect(many({ up: names(7) }).event).toBe("monitor.up");
    });

    it("fits into every service, whatever the names are", () => {
        const long = Array.from({ length: 1000 }, () => "☃".repeat(100));
        const notice = many({ down: long, unreadable: long, up: long });
        expect(`${notice.title}\n${notice.text}`.length).toBeLessThan(1024);
    });

    it("is a message like any other for the services", () => {
        const notice = many({ down: names(100) });
        const body = (kind: ChannelKind, config: Record<string, string>) =>
            JSON.parse(outgoing({ kind, config }, notice)[0]!.body);
        const all = `${notice.title}\n${notice.text}`;
        expect(body("slack", { url: "https://x.test" })).toEqual({ text: all });
        expect(body("discord", { url: "https://x.test" })).toEqual({ content: all });
        expect(body("telegram", { botToken: "t", chatId: "1" })).toEqual({
            chat_id: "1",
            text: all,
        });
        expect(body("ntfy", { server: "https://x.test", topic: "t" }).tags).toEqual([
            "rotating_light",
        ]);
        const [matrix] = outgoing(
            { kind: "matrix", config: { homeserver: "https://x.test", roomId: "r" } },
            notice,
        );
        expect(matrix!.url).toEndWith(`/uk-monitor.down-id-${NOW}`);
    });
});

/** A service that people or programs use, with what it was sent. */
interface Service {
    sent: Notice[];
    calls: number;
    answer: (notice: Notice) => Effect.Effect<void, NotifyFailed>;
}
const limited = (waitMs?: number) =>
    Effect.fail(new NotifyFailed({ reason: "answered HTTP 429", limited: { waitMs } }));
const boom = Effect.fail(new NotifyFailed({ reason: "boom" }));

const storm = async (
    kinds: Record<string, ChannelKind>,
    options: Parameters<typeof open>[0] = {},
) => {
    const services: Record<string, Service> = {};
    for (const name of Object.keys(kinds))
        services[name] = { sent: [], calls: 0, answer: () => Effect.void };
    const notifier = Layer.succeed(Notifier, {
        send: (channel, notice) => {
            const service = services[channel.name!]!;
            service.calls++;
            return Effect.tap(
                Effect.suspend(() => service.answer(notice)),
                () => Effect.sync(() => void service.sent.push(notice)),
            );
        },
    });
    const x = await open({ notifier, baseURL: "http://localhost:5179", ...options });
    if (options.dispatch) await x.app.events!.start();
    const a = await x.signUp();
    const ids: Record<string, string> = {};
    for (const [name, kind] of Object.entries(kinds))
        ids[name] = (
            await a.call("/api/uptime/channel", {
                name,
                kind,
                config:
                    kind === "pagerduty" ? { routingKey: "k" } : { url: `https://${name}.test/` },
            })
        ).id;
    const m = await x.addMonitor(a, { retries: 0, channelIds: Object.values(ids) });
    const [first] = await x.db.select().from(monitors).where(eq(monitors.id, m.id));
    /** `n` monitors, all on all channels, and an alert about each in the outbox. */
    const add = async (n: number) => {
        const more = Array.from({ length: n }, (_, i) => ({
            ...first,
            id: `m${i + 1}`,
            name: `site-${i + 1}`,
            pushToken: null,
        }));
        await x.db.insert(monitors).values(more);
        return more.map(({ id, name }) => ({ id, name }));
    };
    const alert = async (
        about: { id: string; name: string }[],
        event: "monitorDown" | "monitorUp" = "monitorDown",
        fields: Record<string, unknown> = {},
        payload: Record<string, unknown> = {},
    ) => {
        const at = Date.now();
        const rows = about.map(({ id, name }) => ({
            id: `${event}-${id}-${at}`,
            eventId: `${event}-${id}-${at}`,
            listener: "notify",
            name: `uptime.${event}`,
            payload: {
                orgId: first.orgId,
                monitorId: id,
                name,
                incidentId: `${id}-1`,
                since: at,
                at,
                ...(event === "monitorDown" ? { reason: "refused" } : { durationMs: 60_000 }),
                ...payload,
            },
            occurredAt: new Date(at),
            availableAt: new Date(at),
            status: "pending" as const,
            ...fields,
        }));
        await x.db.insert(outbox).values(rows);
    };
    /** They wait for the channel already, and the first of them comes before the others. */
    const waiting = async (
        about: { id: string; name: string }[],
        event?: "monitorDown" | "monitorUp",
    ) => {
        const [first, ...others] = about;
        const at = Date.now() + 30 * SECOND;
        const to = { channelId: ids.chat };
        await alert([first!], event, { availableAt: new Date(at) }, to);
        for (const [i, other] of others.entries())
            await alert([other], event, { availableAt: new Date(at + 2 * SECOND + i * 25) }, to);
    };
    /** The time passes until the first of the waiting alerts is due, and Brick hands it out. */
    const next = async () => {
        const due = (await alerts())
            .filter((r: any) => r.status === "pending")
            .map((r: any) => r.availableAt.getTime());
        const passed = Math.max(0, Math.min(...due) - Date.now());
        await x.db
            .update(outbox)
            .set({ availableAt: sql`${outbox.availableAt} - ${passed} * interval '1 ms'` })
            .where(eq(outbox.status, "pending"));
        await x.app.events!.drain();
    };
    const alerts = async (db: any = x.db) =>
        (await db.select().from(outbox).orderBy(asc(outbox.seq))).filter(
            (r: any) => r.listener === "notify",
        );
    const logged = async (name: string) =>
        (await x.db.select().from(notificationLog))
            .filter((r: any) => r.channelId === ids[name])
            .map((r: any) => `${r.event.slice("uptime.monitor".length)} ${r.monitorId}`);
    const channel = async (name: string) =>
        (await x.db.select().from(channels).where(eq(channels.id, ids[name])))[0];
    return { x, a, ids, services, add, alert, waiting, next, alerts, logged, channel };
};
const until = async (ready: () => boolean | Promise<boolean>, seconds = 15) => {
    for (const end = Date.now() + seconds * SECOND; Date.now() < end; await Bun.sleep(20))
        if (await ready()) return;
    throw new Error("it did not happen in time");
};
const timer = { dispatch: { intervalMs: 50 } };

describeDatabase("alerts in a storm", () => {
    it("tells people of 100 monitors at once in a few messages, and programs one by one", async () => {
        const s = await storm({ chat: "slack", hook: "webhook" }, timer);
        const all = await s.add(100);
        await s.alert(all);
        await until(async () => (await s.logged("chat")).length === 100);
        await until(() => s.services.hook!.sent.length === 100);
        const { sent } = s.services.chat!;
        // The first ones as ever.
        expect(sent.slice(0, 5).map((n) => n.title)).toEqual(
            Array.from({ length: 5 }, () => expect.stringMatching(/^\[DOWN\] site-\d+$/)),
        );
        const rest = sent
            .slice(5)
            .map((n) => Number(/^\[DOWN\] (\d+) monitors$/.exec(n.title)![1]));
        expect(rest.reduce((a, b) => a + b, 0)).toBe(95);
        expect(rest.length).toBeLessThan(4);
        expect(sent.at(-1)!.text).toContain("http://localhost:5179");
        const each = new Set(s.services.hook!.sent.map((n) => n.monitor!.id));
        expect(each.size).toBe(100);
        expect(new Set(await s.logged("chat")).size).toBe(100);
    }, 30_000);

    it("sends a few alerts one by one, as ever", async () => {
        const s = await storm({ chat: "slack" });
        await s.alert(await s.add(5));
        await s.x.app.events!.drain();
        expect(s.services.chat!.sent.map((n) => n.title).sort()).toEqual(
            [1, 2, 3, 4, 5].map((n) => `[DOWN] site-${n}`),
        );
    });

    it("waits as long as a service asks, without using up a try", async () => {
        const s = await storm({ hook: "webhook" }, timer);
        let refusals = 0;
        s.services.hook!.answer = () => (refusals++ < 1 ? limited(1500) : Effect.void);
        const from = Date.now();
        await s.alert(await s.add(1));
        await until(() => refusals === 1);
        await until(async () => (await s.alerts())[0].status === "pending");
        const [waiting] = await s.alerts();
        expect([waiting.attempts, waiting.availableAt.getTime() - from >= 1500]).toEqual([0, true]);
        await until(() => s.services.hook!.sent.length === 1);
        expect(Date.now() - from).toBeGreaterThan(1500);
        await until(async () => (await s.alerts())[0].status === "delivered");
        expect((await s.alerts())[0].attempts).toBe(1);
    });

    it("gives up an alert that is refused for an hour, and says so", async () => {
        const s = await storm({ hook: "webhook", chat: "slack" });
        for (const name of ["hook", "chat"]) s.services[name]!.answer = () => limited(1);
        const [old] = await s.add(1);
        await s.alert([old!], "monitorDown", {}, { at: Date.now() - 61 * 60_000 });
        await s.x.app.events!.drain();
        const rows = await s.alerts();
        expect(rows.map((r: any) => r.status)).toEqual(["delivered", "dead", "dead"]);
        for (const name of ["hook", "chat"])
            expect((await s.channel(name)).lastFailure).toMatchObject({
                reason: "answered HTTP 429, for an hour",
                monitor: { id: old!.id },
            });
    });

    it("does not hold up a channel beside one that hangs, and gives each its own tries", async () => {
        const s = await storm({ hangs: "webhook", bad: "webhook", good: "webhook" }, timer);
        s.services.hangs!.answer = () => Effect.andThen(Effect.sleep(1500), boom);
        s.services.bad!.answer = () => boom;
        const from = Date.now();
        await s.alert(await s.add(60));
        await until(async () => (await s.logged("good")).length === 60);
        expect(Date.now() - from).toBeLessThan(6000);
        const waiting = (await s.alerts()).filter((r: any) => r.payload.channelId === s.ids.bad);
        expect(waiting.length).toBeGreaterThan(0);
        expect(s.services.good!.sent).toHaveLength(60);
    }, 30_000);

    it("tells a service of the outage before it says that it is over", async () => {
        const s = await storm({ pager: "pagerduty" }, timer);
        let refusals = 0;
        s.services.pager!.answer = () => (refusals++ < 1 ? limited(1200) : Effect.void);
        const [m] = await s.add(1);
        await s.alert([m!]);
        await until(() => refusals === 1);
        await s.alert([m!], "monitorUp");
        await until(() => s.services.pager!.sent.length === 2);
        expect(s.services.pager!.sent.map((n) => n.event)).toEqual(["monitor.down", "monitor.up"]);
    });

    it("says once where a monitor is that came back while it waited", async () => {
        const s = await storm({ chat: "slack" });
        const all = await s.add(8);
        await s.waiting(all);
        await Bun.sleep(1000);
        await s.waiting(all.slice(0, 2), "monitorUp");
        await s.next();
        const { sent } = s.services.chat!;
        expect(sent.map((n) => n.title)).toEqual(["[DOWN] 6 monitors, [UP] 2 monitors"]);
        expect((await s.logged("chat")).length).toBe(10);
        expect((await s.alerts()).every((r: any) => r.status === "delivered")).toBe(true);
    });

    it("takes no recovery along while its outage still waits for all channels", async () => {
        const s = await storm({ chat: "slack" });
        const all = await s.add(8);
        const later = { availableAt: new Date(Date.now() + 60_000) };
        await s.alert(all.slice(0, 1), "monitorDown", later);
        await Bun.sleep(5);
        await s.alert(all.slice(0, 1), "monitorUp", later, { channelId: s.ids.chat });
        await s.waiting(all.slice(1));
        await s.next();
        expect(s.services.chat!.sent.map((n) => n.title)).toEqual(["[DOWN] 7 monitors"]);
        const left = (await s.alerts()).filter((r: any) => r.status === "pending");
        expect(left.map((r: any) => r.payload.monitorId)).toEqual(["m1", "m1"]);
    });

    it("does not say again what is logged as said", async () => {
        const s = await storm({ chat: "slack" });
        await s.waiting(await s.add(8));
        const [, second] = await s.alerts();
        await s.x.db.insert(notificationLog).values({
            id: `${second.id}:${s.ids.chat}`,
            channelId: s.ids.chat,
            monitorId: "m2",
            event: "uptime.monitorDown",
        });
        await s.next();
        expect(s.services.chat!.sent.map((n) => n.title)).toEqual(["[DOWN] 7 monitors"]);
        expect((await s.alerts()).every((r: any) => r.status === "delivered")).toBe(true);
    });

    it("leaves out who does not listen any more", async () => {
        const s = await storm({ chat: "slack" });
        const all = await s.add(9);
        await s.waiting(all);
        await s.x.db.delete(monitors).where(eq(monitors.id, "m1"));
        await s.x.db.update(monitors).set({ channelIds: [] }).where(eq(monitors.id, "m2"));
        // The channel is not asked for a monitor that is gone.
        for (let i = 0; i < 3 && s.services.chat!.calls === 0; i++) await s.next();
        expect(s.services.chat!.sent.map((n) => n.title)).toEqual(["[DOWN] 7 monitors"]);
        expect((await s.logged("chat")).length).toBe(7);
    });

    it("counts a try for each alert when their one message fails, and gives all up together", async () => {
        const s = await storm({ chat: "slack" }, { dispatch: { timer: false } });
        s.services.chat!.answer = () => boom;
        await s.waiting(await s.add(12));
        while ((await s.alerts()).some((r: any) => r.status === "pending")) {
            await s.next();
            // Five calls in three seconds, and no more.
            await Bun.sleep(650);
        }
        expect(s.services.chat!.calls).toBe(8);
        const rows = await s.alerts();
        expect(new Set(rows.map((r: any) => `${r.status} ${r.attempts}`))).toEqual(
            new Set(["dead 8"]),
        );
        expect((await s.channel("chat")).lastFailure).toMatchObject({ reason: "boom" });
    }, 30_000);

    it("does not use up the tries of waiting alerts when a new one finds the channel broken", async () => {
        const s = await storm({ chat: "slack" }, { dispatch: { timer: false } });
        s.services.chat!.answer = () => boom;
        const all = await s.add(9);
        const backoff = { attempts: 3, availableAt: new Date(Date.now() + 30 * SECOND) };
        await s.alert(all.slice(0, 8), "monitorDown", backoff, { channelId: s.ids.chat });
        await s.alert(all.slice(8));
        await s.x.app.events!.drain();
        expect(s.services.chat!.calls).toBe(1);
        const rows = await s.alerts();
        expect(rows.map((r: any) => `${r.status} ${r.attempts}`)).toEqual([
            ...Array.from({ length: 8 }, () => "pending 3"),
            "pending 1",
        ]);
        expect(rows[0].availableAt).toEqual(backoff.availableAt);
        // When it works again, one message takes them all along.
        s.services.chat!.answer = () => Effect.void;
        await s.next();
        expect(s.services.chat!.sent.map((n) => n.title)).toEqual(["[DOWN] 9 monitors"]);
    });

    it("says at once when a mail about many is refused for good", async () => {
        const s = await storm({ chat: "slack" });
        s.services.chat!.answer = () =>
            Effect.fail(new NotifyFailed({ reason: "no such mailbox", permanent: true }));
        await s.waiting(await s.add(7));
        await s.next();
        expect((await s.channel("chat")).lastFailure).toMatchObject({ reason: "no such mailbox" });
    });

    it("keeps all tries of the alerts in a message that is refused", async () => {
        const s = await storm({ chat: "slack" });
        s.services.chat!.answer = () => limited(60_000);
        await s.waiting(await s.add(12));
        await s.next();
        const rows = await s.alerts();
        expect(s.services.chat!.calls).toBe(1);
        expect(new Set(rows.map((r: any) => `${r.status} ${r.attempts}`))).toEqual(
            new Set(["pending 0"]),
        );
        expect((await s.channel("chat")).lastFailure).toBeNull();
    });

    it("loses and doubles nothing at a stop", async () => {
        const s = await storm({ hook: "webhook", chat: "slack" }, timer);
        for (const name of ["hook", "chat"]) s.services[name]!.answer = () => Effect.sleep(300);
        await s.alert(await s.add(40));
        await until(() => s.services.hook!.calls >= 5);
        await s.x.app.stop();
        const before = s.services.hook!.sent.length;
        expect(before).toBeLessThan(40);
        const next = await open({ databaseUrl: TEST_DATABASE_URL, ...timer });
        const left = await s.alerts(next.db);
        expect(left.filter((r: any) => r.status === "claimed")).toEqual([]);
        expect(left.every((r: any) => r.status !== "pending" || r.attempts === 0)).toBe(true);
        await next.app.events!.start();
        await until(async () => (await next.db.select().from(notificationLog)).length === 80);
        const hook = next.notifier.sent.filter((n) => n.kind === "webhook");
        const heard = [...s.services.hook!.sent, ...hook.map((n) => n.notice)];
        expect(heard).toHaveLength(40);
        expect(new Set(heard.map((n) => n.monitor!.id)).size).toBe(40);
        const log = await next.db.select().from(notificationLog);
        expect(log).toHaveLength(80);
    }, 30_000);

    it("tells a pager that a location is offline, back and offline in this order, and uses up no try", async () => {
        const s = await storm({ pager: "pagerduty" }, timer);
        let refusals = 0;
        s.services.pager!.answer = () => (refusals++ < 1 ? limited(1200) : Effect.void);
        const [{ orgId }] = await s.x.db.select().from(monitors);
        await s.x.db.insert(locations).values({
            id: "l",
            orgId,
            name: "Paris",
            channelId: s.ids.pager,
            tokenHash: "x",
        });
        const notice = async (event: string, at: number, due = at) =>
            s.x.db.insert(outbox).values({
                id: `${event}-${at}`,
                eventId: `${event}-${at}`,
                listener: "notify-location",
                name: `uptime.${event}`,
                payload: { orgId, locationId: "l", name: "Paris", since: at, at, upgrade: false },
                occurredAt: new Date(at),
                availableAt: new Date(due),
                status: "pending",
            });
        const at = Date.now();
        // The one that waits is due long after the other.
        await notice("locationOffline", at, at + 1500);
        await notice("locationOnline", at + 1);
        await notice("locationOffline", at + 2);
        await until(() => s.services.pager!.sent.length === 3);
        expect(s.services.pager!.sent.map((n) => n.event)).toEqual([
            "location.offline",
            "location.online",
            "location.offline",
        ]);
        await until(async () =>
            (await s.x.rows(outbox)).every((r: any) => r.status === "delivered"),
        );
        expect((await s.x.rows(outbox)).map((r: any) => r.attempts)).toEqual([1, 1, 1]);
    });

    it("does not put back an alert that another server has taken over", async () => {
        const s = await storm({ hook: "webhook" });
        const claimed = { status: "claimed" as const, attempts: 2, claimedAt: new Date() };
        await s.alert(await s.add(1), "monitorDown", claimed);
        const [{ id }] = await s.alerts();
        await Effect.runPromise(putBack(s.x.db, { id, attempts: 1 }, Date.now()));
        expect((await s.alerts())[0]).toMatchObject({ status: "claimed", attempts: 2 });
        await Effect.runPromise(putBack(s.x.db, { id, attempts: 2 }, Date.now()));
        expect((await s.alerts())[0]).toMatchObject({ status: "pending", attempts: 1 });
    });

    it("does not say that a monitor is back while Brick hands out that it is down", async () => {
        const s = await storm({ chat: "slack" });
        const all = await s.add(3);
        await s.waiting(all);
        await Bun.sleep(5);
        await s.waiting(all, "monitorUp");
        const down = "monitorDown-m1";
        const other = await open({ databaseUrl: TEST_DATABASE_URL });
        const ids = await other.db.transaction(async (tx: any) => {
            const mine = await tx
                .select({ id: outbox.id })
                .from(outbox)
                .where(sql`${outbox.id} like ${`${down}-%`}`)
                .for("update");
            expect(mine).toHaveLength(1);
            const taken = await Effect.runPromise(
                takeWaiting(s.x.db, s.ids.chat!, "", 1, new Date()),
            );
            return taken.map((row) => row.id.split("-").slice(0, 2).join("-"));
        });
        expect(ids.sort()).toEqual([
            "monitorDown-m2",
            "monitorDown-m3",
            "monitorUp-m2",
            "monitorUp-m3",
        ]);
    });

    it("lets the next alert wait, also after one that is given up", async () => {
        const s = await storm({ hook: "webhook" }, { dispatch: { timer: false } });
        s.services.hook!.answer = () => limited(60_000);
        const at = Date.now() - 61 * 60_000;
        const [one, two] = await s.add(2);
        await s.alert([one!], "monitorDown", {}, { at });
        await s.x.app.events!.drain();
        await s.alert([two!], "monitorDown", {}, { at });
        await s.x.app.events!.drain();
        expect(s.services.hook!.calls).toBe(1);
        expect((await s.alerts()).map((r: any) => r.status)).toEqual(["dead", "pending"]);
    });

    it("gives waiting alerts to one of two servers", async () => {
        const s = await storm({ chat: "slack" });
        const { chat } = s.ids;
        await s.alert(await s.add(50), "monitorDown", {}, { channelId: chat });
        const other = await open({ databaseUrl: TEST_DATABASE_URL });
        const taken = await Promise.all(
            [s.x.db, other.db].map((db) =>
                Effect.runPromise(takeWaiting(db, chat!, "", 1, new Date())),
            ),
        );
        const ids = taken.flat().map((row) => row.id);
        expect([ids.length, new Set(ids).size]).toEqual([50, 50]);
    });

    it("sends one email for many", async () => {
        const mails: Mail[] = [];
        const mailer = Layer.succeed(Mailer, {
            send: (mail) => Effect.sync(() => void mails.push(mail)),
        });
        const x = await open({
            mailer,
            notifier: notifierLayer(fakeNet({}, () => true)).pipe(Layer.provide(mailer)),
        });
        const a = await x.signUp();
        const config = { email: "ops@example.com" };
        const { id } = await a.call("/api/uptime/channel", { name: "mail", kind: "email", config });
        const m = await x.addMonitor(a, { retries: 0, channelIds: [id] });
        const [first] = await x.db.select().from(monitors).where(eq(monitors.id, m.id));
        const at = Date.now();
        for (let i = 1; i <= 30; i++) {
            const monitorId = `m${i}`;
            await x.db.insert(monitors).values({ ...first, id: monitorId, name: `site-${i}` });
            await x.db.insert(outbox).values({
                id: `e${i}`,
                eventId: `e${i}`,
                listener: "notify",
                name: "uptime.monitorDown",
                payload: {
                    orgId: first.orgId,
                    monitorId,
                    name: `site-${i}`,
                    incidentId: "",
                    since: at,
                    at,
                    reason: "refused",
                    channelId: id,
                },
                occurredAt: new Date(),
                availableAt: new Date(i === 1 ? at : at + 60 * SECOND),
                status: "pending",
            });
        }
        await x.app.events!.drain();
        expect(mails.map((mail) => mail.subject)).toEqual(["[DOWN] 30 monitors"]);
        expect(mails[0]!.text).toContain("and 10 more.");
    });

    it("uses up no try when one Apprise URL is refused and another fails", async () => {
        let calls = 0;
        const x = await open({
            notifier: notifierLayer(
                fakeNet({}, () => true),
                async (_net, _url, { body }) => {
                    calls++;
                    return JSON.parse(body!).urls.includes("one")
                        ? { status: 429 }
                        : { status: 500 };
                },
            ).pipe(Layer.provide(Layer.succeed(Mailer, { send: () => Effect.void }))),
        });
        const a = await x.signUp();
        const config = { server: "https://apprise.test", urls: "json://one.test\njson://two.test" };
        const { id } = await a.call("/api/uptime/channel", { name: "a", kind: "apprise", config });
        const m = await x.addMonitor(a, { retries: 0, channelIds: [id] });
        x.world.down.add("https://site.test/");
        await a.call("/api/uptime/check", { id: m.id });
        await x.app.events!.drain();
        const [row] = (await x.rows(outbox)).filter((r: any) => r.listener === "notify");
        expect([calls, row.status, row.attempts]).toEqual([2, "pending", 0]);
        // Also as the eighth try, it is not over.
        await x.db
            .update(outbox)
            .set({ attempts: 7, availableAt: new Date() })
            .where(eq(outbox.id, row.id));
        await Bun.sleep(1100);
        await x.app.events!.drain();
        const [after] = (await x.rows(outbox)).filter((r: any) => r.listener === "notify");
        expect([calls, after.status, after.attempts]).toEqual([4, "pending", 7]);
        expect((await x.rows(channels))[0].lastFailure).toBeNull();
    });

    it("tells the Apprise URLs that work of the outage and its end while another URL fails", async () => {
        const got: string[] = [];
        const x = await open({
            dispatch: { timer: false },
            notifier: notifierLayer(
                fakeNet({}, () => true),
                async (_net, _url, { body }) => {
                    const { urls, title } = JSON.parse(body!);
                    if (urls.includes("bad")) return { status: 424 };
                    got.push(title);
                    return { status: 200, body: "{}" };
                },
            ).pipe(Layer.provide(Layer.succeed(Mailer, { send: () => Effect.void }))),
        });
        const a = await x.signUp();
        const config = {
            server: "https://apprise.test",
            urls: "json://bad.test\njson://good.test",
        };
        const { id } = await a.call("/api/uptime/channel", { name: "a", kind: "apprise", config });
        const m = await x.addMonitor(a, { retries: 0, channelIds: [id] });
        for (const state of ["down", "up"]) {
            if (state === "down") x.world.down.add("https://site.test/");
            else x.world.down.clear();
            await a.call("/api/uptime/check", { id: m.id });
            await x.app.events!.drain();
        }
        expect(got).toEqual(["[DOWN] site", "[UP] site"]);
    });
});
