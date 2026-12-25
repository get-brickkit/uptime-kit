import { describe, expect, it } from "bun:test";
import { asc, eq, ne, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";
import type { ChannelKind } from "../web/shared/channel-kinds";
import {
    downNotice,
    endedAs,
    Mailer,
    manyNotice,
    Notifier,
    notifierLayer,
    NotifyFailed,
    outgoing,
    upNotice,
    within,
    type Mail,
    type MonitorState,
    type Notice,
} from "../src/notify";
import { makePace, MOST_WAIT_MS, retryAfter, type Went } from "../src/pace";
import { channels, incidents, locations, monitors, notificationLog, outbox } from "../src/schema";
import { putBack, release, takeWaiting, wakeOne } from "../src/waiting-alerts";
import { guardedRequest } from "../src/ssrf";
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
    const notice = downNotice({ id: "m", name: "a" }, "refused", NOW);
    const failed = await Effect.runPromise(
        Effect.gen(function* () {
            return yield* (yield* Notifier).send({ kind: "slack", config }, notice);
        }).pipe(Effect.flip, Effect.provide(layer)),
    );
    server.stop(true);
    return failed;
};

describe("a refusal over the network", () => {
    it("is read from the header and from the body", async () => {
        const headers = { "retry-after": "7" };
        expect((await refusal(() => new Response("x", { status: 429, headers }))).limited).toEqual({
            waitMs: 7000,
        });
        expect(
            (await refusal(() => Response.json({ retry_after: 1.5 }, { status: 429 }))).limited,
        ).toEqual({
            waitMs: 1500,
        });
        expect(
            (await refusal(() => new Response("x", { status: 500, headers }))).limited,
        ).toBeUndefined();
    });

    it("counts also when its body cannot be read", async () => {
        const headers = { "retry-after": "7", "content-encoding": "gzip" };
        expect(
            (await refusal(() => new Response("not gzip", { status: 429, headers }))).limited,
        ).toEqual({
            waitMs: 7000,
        });
    });
});

describe("a message that a service does not take", () => {
    it("is told from a channel that fails", async () => {
        for (const [status, rejected] of [
            [400, true],
            [413, true],
            [422, true],
            [403, false],
            [500, false],
        ] as const)
            expect((await refusal(() => new Response("x", { status }))).rejected).toBe(rejected);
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
        expect((await refusal(endless)).limited).toEqual({ waitMs: 7000 });
    });
});

/** A pace with a clock that the test moves. */
const paced = () => {
    const at = { now: NOW };
    const pace = makePace(() => at.now);
    const people = (waited = false) => pace.begin("c", "people", waited);
    const programs = () => pace.begin("c", "programs", false);
    const fill = (begin: () => unknown) => {
        let count = 0;
        while (begin() === null) count++;
        return count;
    };
    return { at, pace, people, programs, fill };
};

describe("the pace of one channel", () => {
    it("lets five go to people at once, and wakes one of the others after three seconds", () => {
        const { at, pace, people, fill } = paced();
        expect(fill(people)).toBe(5);
        expect(pace.begin("another", "people", false)).toBeNull();
        at.now += 100;
        for (let i = 0; i < 5; i++) pace.done("c", "sent");
        expect(pace.next("c", "people")).toMatchObject({ at: NOW + 3000, wait: 2900 });
        // One is enough.
        expect(pace.next("c", "people")).toBeNull();
        at.now = NOW + 3000;
        expect(people(true)).toBeNull();
        expect(people(true)).not.toBeNull();
    });

    it("has the others wait long, so that they do not ask again and again", () => {
        const { pace, people, fill } = paced();
        fill(people);
        const [a, b] = [people()!, people()!];
        expect(a.far - NOW).toBeGreaterThan(60_000);
        expect(b.far - a.far).toBe(25);
        for (let i = 0; i < 5; i++) pace.done("c", { limited: 300_000 });
        expect(people()!.far - NOW).toBeGreaterThanOrEqual(360_000);
    });

    it("keeps out of Brick's slots with a channel that hangs, and trusts one that works", () => {
        const { at, pace, programs, fill } = paced();
        expect(fill(programs)).toBe(5);
        for (let i = 0; i < 5; i++) pace.done("c", "failed");
        at.now += SECOND;
        expect(fill(programs)).toBe(1);
        pace.done("c", "sent");
        expect(pace.more("c", "programs")).toBe(19);
    });

    it("waits as long as it is told, and never longer than five minutes", () => {
        const { at, pace, people } = paced();
        const refuse = (limited: number | undefined) => {
            expect(people()).toBeNull();
            const { until } = pace.done("c", { limited });
            const wait = until - at.now;
            at.now = until - 1;
            expect(people()).not.toBeNull();
            at.now = until + 10 * SECOND;
            return wait;
        };
        expect(refuse(7000)).toBe(7000);
        expect(refuse(0)).toBe(1000);
        expect(refuse(1e15)).toBe(MOST_WAIT_MS);
    });

    it("waits longer each time, a minute at most after a failure, and forgets it after a success", () => {
        for (const [went, last] of [
            [{ limited: undefined }, [64, 128, 256, 300, 300]],
            ["failed", [60, 60, 60, 60, 60]],
        ] as const) {
            const { at, pace, people } = paced();
            const waits = Array.from({ length: 11 }, () => {
                expect(people()).toBeNull();
                const { until } = pace.done("c", went);
                const wait = until - at.now;
                at.now = until + 10 * SECOND;
                return wait / SECOND;
            });
            expect(waits).toEqual([1, 2, 4, 8, 16, 32, ...last]);
            people();
            pace.done("c", "sent");
            people();
            expect(pace.done("c", went).until - at.now).toBe(1000);
        }
    });

    it("says when a channel has failed for two minutes and for an hour, whatever the failures are", () => {
        const { at, pace, people } = paced();
        const after = (ms: number, went: Went) => {
            at.now = NOW + ms;
            expect(people()).toBeNull();
            const { show, giveUpBefore } = pace.done("c", went);
            return [show, giveUpBefore === null ? null : giveUpBefore - NOW];
        };
        const [minute, hour] = [60_000, 3_600_000];
        expect(after(0, "failed")).toEqual([false, null]);
        expect(after(2 * minute - 1, { limited: 1 })).toEqual([false, null]);
        expect(after(3 * minute, "failed")).toEqual([true, null]);
        expect(after(hour - 1, "failed")).toEqual([true, null]);
        expect(after(hour + 2 * minute, { limited: 1 })).toEqual([true, 2 * minute]);
        expect(after(hour + 9 * minute, "sent")).toEqual([false, null]);
        expect(after(hour + 10 * minute, "failed")).toEqual([false, null]);
    });

    it("uses up one try of an alert until the channel works again", () => {
        const { pace, people } = paced();
        expect([pace.uses("c", "a"), pace.uses("c", "a"), pace.uses("c", "b")]).toEqual([
            true,
            false,
            true,
        ]);
        people();
        pace.done("c", "sent");
        expect(pace.uses("c", "a")).toBe(true);
    });

    it("is quiet after a message about many, also when a single one ends meanwhile", () => {
        const { at, pace, people } = paced();
        for (let i = 0; i < 2; i++) people();
        pace.speak("c");
        pace.done("c", "sent");
        expect(people()).not.toBeNull();
        at.now += SECOND;
        pace.done("c", "sent", true);
        at.now = NOW + 10 * SECOND;
        expect(people()).not.toBeNull();
        at.now = NOW + 11 * SECOND;
        expect(people()).toBeNull();
    });

    it("keeps a longer wait that a service asked for while a message about many was on its way", () => {
        const { at, pace, people } = paced();
        for (let i = 0; i < 2; i++) people();
        pace.speak("c");
        pace.done("c", { limited: 60_000 });
        at.now += SECOND;
        expect(pace.done("c", "sent", true).until).toBe(NOW + 60_000);
    });

    it("starts afresh with a channel that has other settings", () => {
        const { at, pace, people } = paced();
        pace.settings("c", "a");
        people();
        pace.done("c", { limited: 300_000 });
        pace.settings("c", "a");
        expect(people()).not.toBeNull();
        pace.settings("c", "b");
        expect(people()).toBeNull();
        at.now += 2 * 60 * 60_000;
        expect(pace.done("c", "failed")).toMatchObject({ show: false, giveUpBefore: null });
    });

    it("lets the others go on while a channel is slow, and says so after two minutes", () => {
        const { at, pace, programs, fill } = paced();
        expect(fill(programs)).toBe(5);
        for (let i = 0; i < 5; i++) pace.done("c", "slow");
        at.now += SECOND;
        expect(pace.more("c", "programs")).toBe(20);
        at.now += SECOND;
        expect(pace.more("c", "programs")).toBe(20);
        // The first alerts each hold a slot of Brick, and those that wait share one.
        expect(programs()).not.toBeNull();
        at.now += SECOND;
        expect(pace.more("c", "programs")).toBe(10);
        at.now = NOW + 120_000;
        expect(pace.done("c", "slow")).toMatchObject({ show: true, giveUpBefore: null });
        at.now = NOW + 2 * 60 * 60_000;
        expect(pace.done("c", "slow")).toMatchObject({ show: true, giveUpBefore: null });
        expect(pace.done("c", "sent").show).toBe(false);
    });

    it("does not believe that nobody waits when an alert went back meanwhile", () => {
        const { pace } = paced();
        const asked = pace.next("c", "programs")!;
        pace.waits("c");
        expect(pace.nobody("c", asked.parked)).toBe(false);
        const again = pace.next("c", "programs")!;
        expect(again).not.toBeNull();
        expect(pace.nobody("c", again.parked)).toBe(true);
        expect(pace.next("c", "programs")).toBeNull();
    });

    it("wakes another when the one that was woken comes much later", () => {
        const { at, pace } = paced();
        pace.next("c", "programs");
        pace.leads("c", at.now + 60_000);
        expect(pace.next("c", "programs")).not.toBeNull();
        expect(pace.next("c", "programs")).toBeNull();
    });

    it("counts refusals of alerts that were on their way together once", () => {
        const { pace, people, fill } = paced();
        fill(people);
        const until = Array.from({ length: 5 }, () => pace.done("c", { limited: undefined }).until);
        expect(new Set(until)).toEqual(new Set([NOW + 1000]));
    });
});

describe("one message for many", () => {
    const names = (n: number, name = "shop") =>
        Array.from({ length: n }, (_, i) => `${name}-${i + 1}`);
    type Lists = Partial<Record<MonitorState, string[]>>;
    const link = "https://status.example.com";
    const both = (lists: Lists) =>
        manyNotice(
            Object.entries(lists).flatMap(([state, all]) =>
                all.map((name) => ({ name, state: state as MonitorState })),
            ),
            link,
            "id",
            NOW,
        );
    const many = (lists: Lists) => both(lists).notice;

    it("has the count, at most 20 names, and a link", () => {
        const { title, text, event } = many({ down: names(100) });
        expect([title, event]).toEqual(["[DOWN] 100 monitors", "monitor.down"]);
        expect(text).toBe(`100 monitors went down: ${names(20).join(", ")} and 80 more.\n${link}`);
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
            "2 monitors went down: shop-1 and shop-2.",
            "1 status page could not be read: GitHub.",
            "7 monitors came back up: api-1, api-2, api-3, api-4, api-5, api-6 and api-7.",
            link,
        ]);
        expect(event).toBe("monitor.down");
        expect(many({ up: names(7) }).event).toBe("monitor.up");
    });

    it("does not call it back up when an outage ends for another reason", () => {
        const { title, text, event } = many({ quiet: names(2), readable: ["GitHub"] });
        expect(title).toBe("[ANSWERS AGAIN] 1 monitor, [NO REPEAT] 2 monitors");
        expect(text.split("\n")).toEqual([
            "1 status page could be read again, with no outage: GitHub.",
            "2 monitors had alerts that were dropped without a repeat or a resolved notice. This does not mean that they are back up: shop-1 and shop-2.",
            link,
        ]);
        expect(event).toBe("monitor.up");
        const note = "Dropped after 24 hours without a repeat or a resolved notice: Disk";
        expect(endedAs({ note })).toBe("quiet");
        expect(endedAs({ note: `Kept. ${note}` })).toBe("quiet");
        expect(endedAs({ note: "Kept" })).toBe("up");
        expect(endedAs()).toBe("up");
    });

    it("fits into every service, whatever the names are", () => {
        const long = Array.from({ length: 1000 }, () => "☃".repeat(100));
        const states: MonitorState[] = ["down", "unreadable", "up", "readable", "quiet"];
        const notice = many(Object.fromEntries(states.map((state) => [state, long])));
        expect(`${notice.title}\n${notice.text}`.length).toBeLessThan(1024);
    });

    it("cuts no emoji in half, and says which monitors it names", () => {
        // The cut falls into the emoji for one of the two.
        const odd = [`${"a".repeat(58)}😀😀`, `${"a".repeat(57)}😀😀`];
        const { notice, named } = both({ down: [...odd, ...names(30)], up: names(3, "api") });
        expect(notice.text.isWellFormed()).toBe(true);
        expect(notice.text).toContain(`${"a".repeat(58)}…, ${"a".repeat(57)}😀…`);
        for (const { name } of named) expect(notice.text).toContain(name.slice(0, 50));
        const said = notice.text.match(/and (\d+) more/)!;
        expect(named).toHaveLength(35 - Number(said[1]));
        for (const kind of ["pagerduty", "opsgenie"] as const) {
            const text = `${"a".repeat(kind === "opsgenie" ? 129 : 999)}😀`;
            const [out] = outgoing({ kind, config: {} }, { ...notice, title: text, text });
            expect(out!.body).not.toMatch(/\\ud83d/);
        }
    });

    it("is a message like any other for the services", () => {
        const notice = many({ down: names(100) });
        const body = (kind: ChannelKind, config: Record<string, string>) =>
            JSON.parse(outgoing({ kind, config }, notice)[0]!.body);
        const all = `${notice.title}\n${notice.text}`;
        expect(body("slack", { url: "https://x.test" })).toEqual({ text: all });
        expect(body("discord", { url: "https://x.test" }).content).toEqual(all);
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

describe("an alert that comes late", () => {
    const at = Date.UTC(2026, 11, 26, 14, 5, 30);
    const m = { id: "m", name: "shop" };
    const minutes = (n: number) => at + n * 60_000;

    it("says when it was, and one that is on time stays as it is", () => {
        const down = (now: number, reminder = false) =>
            downNotice(m, "refused", at, { since: at, now, reminder }).text;
        expect(down(minutes(5))).toBe("shop is down: refused");
        expect(down(minutes(5), true)).toBe("shop is down: refused (still down)");
        expect(down(minutes(6))).toBe("shop went down at 14:05 UTC: refused");
        expect(down(minutes(6), true)).toBe("shop was still down at 14:05 UTC: refused");
        expect(down(minutes(24 * 60))).toBe("shop went down at 14:05 UTC on 2026-12-26: refused");
        const up = (now: number) => upNotice(m, 120_000, at, { note: "Kept" }, now).text;
        expect(up(minutes(5))).toBe("shop is back up after 2 min. Kept.");
        expect(up(minutes(6))).toBe("shop came back up at 14:05 UTC, after 2 min. Kept.");
        const reason = "Cannot read the status page: HTTP 500";
        expect(downNotice(m, reason, at, { now: minutes(6) }).text).toBe(
            `shop, at 14:05 UTC: ${reason}. This does not mean that the service was down.`,
        );
        expect(upNotice(m, 120_000, at, { reason }, minutes(6)).text).toBe(
            "shop: the status page could be read again at 14:05 UTC, after 2 min, and reported no outage.",
        );
    });
});

describe("a service that does not answer in time", () => {
    it("has the alert maybe, unless the request never went out", async () => {
        const told = async (sent: boolean) => {
            const net = fakeNet({}, () => true);
            const layer = notifierLayer(net, async (_net, _url, { onSent }) => {
                if (sent) onSent!();
                return new Promise(() => {});
            }).pipe(Layer.provide(Layer.succeed(Mailer, { send: () => Effect.void })));
            const target = { kind: "webhook" as const, config: { url: "https://x.test" } };
            const notice = downNotice({ id: "m", name: "a" }, "refused", NOW);
            const send = Effect.flatMap(Effect.service(Notifier), (n) => n.send(target, notice));
            return (await Effect.runPromise(send.pipe(Effect.flip, Effect.provide(layer)))).told;
        };
        expect(await Promise.all([told(true), told(false)])).toEqual(["maybe", undefined]);
    }, 20_000);

    it("has it maybe also when the time of its whole channel is over first", async () => {
        const late = (sent: boolean) =>
            within(Date.now() + 50, (mark) => {
                if (sent) mark();
                return Effect.never;
            }).pipe(Effect.flip, Effect.runPromise);
        expect((await late(true)).told).toBe("maybe");
        expect((await late(false)).told).toBeUndefined();
    });

    it("is told from one that nobody listens on", async () => {
        const calls: string[] = [];
        const net = { resolve: async () => ["127.0.0.1"], allowed: () => true };
        const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
        const url = `http://127.0.0.1:${server.port}/`;
        await guardedRequest(net, url, { onSent: () => calls.push("open") });
        server.stop(true);
        await guardedRequest(net, url, { onSent: () => calls.push("closed") }).catch(() => {});
        expect(calls).toEqual(["open"]);
    });
});

describe("a name that looks like a mention", () => {
    it("calls nobody, in one alert and in one for many", () => {
        expect(
            JSON.parse(
                outgoing(
                    { kind: "mattermost", config: { url: "https://x.test" } },
                    downNotice({ id: "m", name: "-@all .@here api/@all" }, "refused", NOW),
                )[0]!.body,
            ).text,
        ).not.toMatch(/@all|@here/);
        const link = "https://unpkg.com/@scope/pkg";
        const linked = downNotice({ id: "m", name: link }, "refused", NOW);
        const [out] = outgoing({ kind: "mattermost", config: { url: "https://x.test" } }, linked);
        expect(JSON.parse(out!.body).text).toContain(link);
        const name = "@everyone <!channel> <@U1> a & b <users/all> ops@example.com";
        const one = downNotice({ id: "m", name }, "refused", NOW);
        const many = manyNotice([{ name, state: "down" }], "https://x.test", "id", NOW).notice;
        for (const notice of [one, many]) {
            const body = (kind: ChannelKind) =>
                JSON.parse(outgoing({ kind, config: { url: "https://x.test" } }, notice)[0]!.body);
            expect(body("discord").allowed_mentions).toEqual({ parse: [] });
            expect(body("discord").content).toContain(name);
            expect(body("slack").text).toContain(
                "@everyone &lt;!channel&gt; &lt;@U1&gt; a &amp; b &lt;users/all&gt;",
            );
            for (const kind of ["mattermost", "rocketchat", "google_chat", "telegram"] as const) {
                const { text } = body(kind);
                expect(text).not.toMatch(/@everyone|<!|<@|<users/);
                expect(text.replaceAll("\u200b", "")).toContain(name);
                expect(text).toContain("ops@example.com");
            }
            expect(body("matrix")["m.mentions"]).toEqual({});
        }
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
        send: (channel, notice, onSent) => {
            const service = services[channel.name!]!;
            service.calls++;
            onSent?.();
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
    const alerts = async (db: any = x.db) =>
        (await db.select().from(outbox).orderBy(asc(outbox.seq))).filter(
            (r: any) => r.listener === "notify",
        );
    /** Such as "pending 1": how many tries are used up. */
    const states = async () => [
        ...new Set((await alerts()).map((r: any) => `${r.status} ${r.attempts}`)),
    ];
    const logged = async (name: string) =>
        (await x.db.select().from(notificationLog))
            .filter((r: any) => r.channelId === ids[name])
            .map((r: any) => `${r.event.slice("uptime.monitor".length)} ${r.monitorId}`);
    const channel = async (name: string) =>
        (await x.db.select().from(channels).where(eq(channels.id, ids[name])))[0];
    return {
        x,
        a,
        ids,
        services,
        add,
        alert,
        waiting,
        next: x.next,
        alerts,
        logged,
        channel,
        states,
    };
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

    it("gives up an alert when its channel has refused for an hour, and says so", async () => {
        const s = await storm({ hook: "webhook", chat: "slack" });
        for (const name of ["hook", "chat"]) s.services[name]!.answer = () => limited(1);
        const all = await s.add(7);
        await s.alert(all);
        await s.x.later(0);
        const from = Date.now();
        await s.x.later(59 * 60_000);
        const rest = (rows: any[]) => rows.filter((r) => r.payload.channelId);
        expect(new Set(rest(await s.alerts()).map((r) => r.status))).toEqual(new Set(["pending"]));
        await s.x.later(2 * 60_000);
        expect(rest(await s.alerts()).map((r) => r.status)).toEqual(Array(14).fill("dead"));
        expect(Date.now() - from).toBeLessThan(10_000);
        for (const name of ["hook", "chat"])
            expect((await s.channel(name)).lastFailure).toMatchObject({
                reason: "answered HTTP 429, for an hour",
            });
    });

    it("counts the hour from the first refusal, so what is old already gets its hour too", async () => {
        const s = await storm({ hook: "webhook" });
        let refuses = true;
        s.services.hook!.answer = () => (refuses ? limited(1000) : Effect.void);
        await s.alert(await s.add(30), "monitorDown", {}, { at: Date.now() - 2 * 60 * 60_000 });
        await s.x.later(0);
        await s.x.later(30 * 60_000);
        expect(await s.states()).toEqual(["pending 0"]);
        refuses = false;
        await s.x.settle();
        expect(s.services.hook!.sent).toHaveLength(30);
    });

    it("asks a channel that hangs with one alert, and the others keep their tries", async () => {
        const s = await storm({ hook: "webhook" }, { dispatch: { timer: false } });
        s.services.hook!.answer = () => boom;
        await s.alert(await s.add(40));
        await s.x.app.events!.drain();
        const first = s.services.hook!.calls;
        expect(first).toBeLessThanOrEqual(5);
        // The waits of 1, 2, 4, 8, 16, 32 and 60 seconds.
        for (let i = 1; i <= 7; i++) {
            expect((await s.channel("hook")).lastFailure).toBeNull();
            await s.next();
            expect(s.services.hook!.calls).toBe(first + i);
        }
        expect((await s.channel("hook")).lastFailure).toMatchObject({ reason: "boom" });
        const rows = await s.alerts();
        expect(rows.every((r: any) => r.status === "pending" && r.attempts <= 1)).toBe(true);
        expect(rows.filter((r: any) => r.attempts === 0).length).toBeGreaterThanOrEqual(
            40 - first - 7,
        );
        // As soon as one gets through, all the others go.
        s.services.hook!.answer = () => Effect.void;
        for (let i = 0; i < 4; i++) await s.next();
        expect(s.services.hook!.sent).toHaveLength(40);
        expect((await s.channel("hook")).lastFailure).toBeNull();
    });

    it("tells a slow service of all, each at most 8 times", async () => {
        const s = await storm({ hook: "webhook" }, { dispatch: { timer: false } });
        const slow = Effect.fail(
            new NotifyFailed({ reason: "timed out after 10s", told: "maybe" }),
        );
        const calls = new Map<string, number>();
        const order: string[] = [];
        s.services.hook!.answer = ({ monitor }) => {
            calls.set(monitor!.id, (calls.get(monitor!.id) ?? 0) + 1);
            order.push(monitor!.id);
            return slow;
        };
        await s.alert(await s.add(100));
        await s.x.app.events!.drain();
        for (let i = 0; i < 12 && calls.size < 100; i++) await s.next();
        expect(calls.size).toBe(100);
        // Nobody is told again long before the others are told once.
        expect(order.length).toBeLessThan(160);
        for (let i = 0; i < 400; i++) {
            if (!(await s.states()).some((state: any) => state.startsWith("pending"))) break;
            await s.next();
        }
        expect(await s.states()).toEqual(["dead 8"]);
        expect(new Set(calls.values())).toEqual(new Set([8]));
        expect((await s.channel("hook")).lastFailure).toMatchObject({
            reason: "timed out after 10s",
        });
    }, 60_000);

    it("sends one by one what a service breaks on when it is many", async () => {
        const s = await storm({ chat: "slack" }, { dispatch: { timer: false } });
        const broken = Effect.fail(new NotifyFailed({ reason: "answered HTTP 500", broken: true }));
        s.services.chat!.answer = (notice) => (notice.many ? broken : Effect.void);
        await s.waiting(await s.add(25));
        for (let i = 0; i < 60 && (await s.logged("chat")).length < 25; i++) await s.next();
        expect(new Set(await s.logged("chat")).size).toBe(25);
        // Twice, once more after a single one got through, and for the few that were not named.
        expect(s.services.chat!.calls).toBeLessThanOrEqual(25 + 4);
        // A service that was only down gets one message.
        const t = await storm({ chat: "slack" }, { dispatch: { timer: false } });
        t.services.chat!.answer = () => broken;
        await t.waiting(await t.add(25));
        for (let i = 0; i < 5; i++) await t.next();
        t.services.chat!.answer = () => Effect.void;
        for (let i = 0; i < 4; i++) await t.next();
        expect(t.services.chat!.sent.map((n) => (n.many ? "many" : "one"))).toEqual([
            "one",
            "many",
        ]);
    });

    it("does not wait for the first alerts when a service takes its time", async () => {
        const s = await storm({ hook: "webhook" }, timer);
        const from = Date.now();
        let answer = () => {};
        const answered = new Promise<void>((resolve) => (answer = resolve));
        s.services.hook!.answer = () => Effect.promise(() => answered);
        await s.alert(await s.add(40));
        await until(() => s.services.hook!.calls === 40);
        // All are out before a request would time out.
        expect(Date.now() - from).toBeLessThan(8000);
        answer();
    }, 30_000);

    it("does not wait for a recovery that the channel is not told of", async () => {
        const s = await storm(
            { hook: "webhook", other: "webhook" },
            { dispatch: { timer: false } },
        );
        await s.x.db
            .update(channels)
            .set({ sendOnRecovery: false })
            .where(eq(channels.id, s.ids.hook));
        const [m] = await s.add(1);
        await s.alert([m!], "monitorUp", { status: "claimed", claimedAt: new Date() });
        await Bun.sleep(5);
        await s.alert([m!]);
        await s.x.app.events!.drain();
        expect(s.services.hook!.sent.map((n) => n.event)).toEqual(["monitor.down"]);
        expect(s.services.other!.sent).toEqual([]);
    });

    it("goes past an alert that a service never takes, and gives that one up after 8 tries", async () => {
        const s = await storm({ hook: "webhook" }, { dispatch: { timer: false } });
        s.services.hook!.answer = (notice) => (notice.monitor!.id === "m1" ? boom : Effect.void);
        const all = await s.add(20);
        for (const [i, one] of all.entries()) {
            await s.alert(i === 0 ? all.slice(0, 2) : [one]);
            for (let wakes = 0; wakes < 3; wakes++) await s.next();
        }
        const rows = await s.alerts();
        expect(
            rows
                .filter((r: any) => r.payload.monitorId !== "m1")
                .every((r: any) => r.status === "delivered"),
        ).toBe(true);
        expect(rows[0]).toMatchObject({ status: "dead", attempts: 8 });
    });

    it("leaves the alerts alone that wait for a refusal to end", async () => {
        const s = await storm({ hook: "webhook", chat: "slack" }, { dispatch: { timer: false } });
        for (const name of ["hook", "chat"]) s.services[name]!.answer = () => limited(300_000);
        await s.alert(await s.add(200));
        await s.x.app.events!.drain();
        const soon = async (minutes: number) =>
            (await s.alerts()).filter(
                (r: any) => r.status === "pending" && r.availableAt < Date.now() + minutes * 60_000,
            ).length;
        expect(await soon(4.9)).toBe(0);
        // One for each channel.
        expect(await soon(5.4)).toBe(2);
        await s.next();
        await s.next();
        expect([s.services.hook!.calls, s.services.chat!.calls].every((n) => n <= 7)).toBe(true);
        // The others were not asked, and wait still.
        expect(await soon(10.4)).toBeLessThanOrEqual(2);
    });

    it("does not hold up a channel beside one that hangs, and gives each its own tries", async () => {
        const s = await storm({ hangs: "webhook", bad: "webhook", good: "webhook" }, timer);
        s.services.hangs!.answer = () => Effect.andThen(Effect.sleep(1500), boom);
        s.services.bad!.answer = () => boom;
        const from = Date.now();
        await s.alert(await s.add(60));
        await until(async () => (await s.logged("good")).length === 60);
        expect(Date.now() - from).toBeLessThan(6000);
        const waiting = async () =>
            (await s.alerts()).filter((r: any) => r.payload.channelId === s.ids.bad).length;
        await until(async () => (await waiting()) === 60);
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
        // One about a monitor that is gone passes on.
        for (let i = 0; i < 3 && s.services.chat!.calls === 0; i++) await s.next();
        expect(s.services.chat!.sent.map((n) => n.title)).toEqual(["[DOWN] 7 monitors"]);
        expect((await s.logged("chat")).length).toBe(7);
    });

    it("counts one try for each alert when their one message fails, and gives all up together", async () => {
        const s = await storm({ chat: "slack" }, { dispatch: { timer: false } });
        s.services.chat!.answer = () => boom;
        await s.waiting(await s.add(12));
        for (let i = 1; i <= 8; i++) {
            await s.next();
            expect(s.services.chat!.calls).toBe(i);
            expect(await s.states()).toEqual(["pending 1"]);
        }
        expect((await s.channel("chat")).lastFailure).toMatchObject({ reason: "boom" });
        await s.x.settle();
        expect(await s.states()).toEqual(["dead 1"]);
        expect((await s.channel("chat")).lastFailure).toMatchObject({
            reason: "boom, for an hour",
        });
    });

    it("gives up at the eighth try all that were in the message", async () => {
        const s = await storm({ chat: "slack" }, { dispatch: { timer: false } });
        s.services.chat!.answer = () => boom;
        const all = await s.add(8);
        await s.alert(all, "monitorDown", { attempts: 7 }, { channelId: s.ids.chat });
        await s.x.db
            .update(outbox)
            .set({ availableAt: new Date(Date.now() + 60_000) })
            .where(sql`${outbox.payload}->>'monitorId' <> 'm1'`);
        await s.next();
        expect(s.services.chat!.calls).toBe(1);
        expect(await s.states()).toEqual(["dead 8"]);
        expect((await s.channel("chat")).lastFailure).toMatchObject({ reason: "boom" });
    });

    it("does not lose the others when a service does not take one of the names", async () => {
        const s = await storm({ chat: "slack" }, { dispatch: { timer: false } });
        const rejected = Effect.fail(
            new NotifyFailed({ reason: "answered HTTP 400", rejected: true }),
        );
        s.services.chat!.answer = (notice) =>
            notice.text.includes("site-3 ") || notice.text.includes("site-3,")
                ? rejected
                : Effect.void;
        const all = await s.add(60);
        await s.waiting(all);
        for (let i = 0; i < 40 && (await s.logged("chat")).length < 59; i++) await s.next();
        expect(new Set(await s.logged("chat")).size).toBe(59);
        const { sent } = s.services.chat!;
        // The 20 names of the first message by themselves, less the bad one, and the others together.
        expect(sent.filter((n) => n.monitor).length).toBe(19);
        expect(sent.filter((n) => n.many).map((n) => n.title)).toEqual(["[DOWN] 40 monitors"]);
        const [left] = (await s.alerts()).filter((r: any) => r.status !== "delivered");
        expect(left.payload).toMatchObject({ monitorId: "m3", alone: true });
        // And it never comes into a message about many again.
        await s.waiting(all.slice(10, 20));
        for (let i = 0; i < 24; i++) await s.next();
        expect(sent.filter((n) => n.many).map((n) => n.title)).toEqual([
            "[DOWN] 40 monitors",
            "[DOWN] 10 monitors",
        ]);
    });

    it("gives the reasons for which outages ended in one message for many", async () => {
        const s = await storm({ chat: "slack" });
        const all = await s.add(9);
        const [first] = await s.x.db.select().from(monitors);
        await s.x.db.insert(incidents).values(
            all.slice(0, 5).map(({ id }, i) => ({
                id: `${id}-1`,
                orgId: first.orgId,
                monitorId: id,
                startedAt: 1,
                reason: i === 4 ? "Cannot read the status page: HTTP 500" : "Disk",
                note:
                    i === 4
                        ? ""
                        : "Dropped after 24 hours without a repeat or a resolved notice: Disk",
            })),
        );
        await s.waiting(all, "monitorUp");
        await s.next();
        const [notice] = s.services.chat!.sent;
        expect(notice!.title).toBe(
            "[UP] 4 monitors, [ANSWERS AGAIN] 1 monitor, [NO REPEAT] 4 monitors",
        );
        expect(notice!.text).toContain(
            "4 monitors came back up: site-6, site-7, site-8 and site-9.",
        );
        expect(notice!.text).toContain("dropped without a repeat");
    });

    it("has a new alert wait for an older one about the same monitor, though the channel is free", async () => {
        const s = await storm({ pager: "pagerduty" }, { dispatch: { timer: false } });
        const [m] = await s.add(1);
        const later = { availableAt: new Date(Date.now() + 60_000) };
        await s.alert([m!], "monitorDown", later, { channelId: s.ids.pager });
        await Bun.sleep(5);
        await s.alert([m!], "monitorUp");
        await s.x.app.events!.drain();
        for (let i = 0; i < 3; i++) await s.next();
        expect(s.services.pager!.sent.map((n) => n.event)).toEqual(["monitor.down", "monitor.up"]);
    });

    it("has room again after sends that broke off", async () => {
        for (const kind of ["webhook", "slack"] as const) {
            const s = await storm({ to: kind }, { dispatch: { timer: false, maxBackoffMs: 1 } });
            // The first message for many breaks off too.
            s.services.to!.answer = () => Effect.die("broken");
            await s.waiting(await s.add(7));
            await s.x.db.update(outbox).set({
                payload: sql`${outbox.payload} || ${JSON.stringify({ channelId: s.ids.to })}::jsonb`,
            });
            for (let i = 0; i < 6; i++) await s.next();
            expect(s.services.to!.calls).toBeGreaterThan(0);
            expect(s.services.to!.sent).toHaveLength(0);
            s.services.to!.answer = () => Effect.void;
            await s.x.db
                .update(outbox)
                .set({ status: "pending", attempts: 0 })
                .where(ne(outbox.status, "delivered"));
            await s.x.settle();
            expect(new Set(await s.logged("to")).size).toBe(7);
        }
    });

    it("leaves out of a message what is over, what nobody wants to hear and what is not its own", async () => {
        const s = await storm({ chat: "slack" });
        const all = await s.add(12);
        const change = (id: string, fields: Record<string, unknown>) =>
            s.x.db.update(monitors).set(fields).where(eq(monitors.id, id));
        // Another outage took the place of this one.
        await change("m2", { type: "statuspage", state: "down", failingSince: 5 });
        const { orgId } = await s.x.signUp();
        await change("m3", { orgId });
        await s.x.db.update(channels).set({ sendOnRecovery: false });
        await s.waiting(all.slice(0, 9));
        await s.waiting(all.slice(9), "monitorUp");
        await s.next();
        expect(s.services.chat!.sent.map((n) => n.title)).toEqual(["[DOWN] 7 monitors"]);
        expect(s.services.chat!.sent[0]!.text).not.toMatch(/site-[23][ ,.]/);
        expect((await s.alerts()).every((r: any) => r.status === "delivered")).toBe(true);
    });

    it("says so when the last try of a message for many is cut off", async () => {
        const dispatch = { timer: false, claimTimeoutMs: 500 };
        const s = await storm({ chat: "slack" }, { dispatch });
        s.services.chat!.answer = () => Effect.never;
        await s.waiting(await s.add(8));
        await s.x.db
            .update(outbox)
            .set({ attempts: 7 })
            .where(sql`${outbox.payload}->>'monitorId' = 'm3'`);
        await s.next();
        expect(s.services.chat!.calls).toBe(1);
        expect((await s.channel("chat")).lastFailure).toMatchObject({
            reason: "the last try did not finish",
            monitor: { id: "m3" },
        });
    });

    it("does not end a claim that another server has taken over", async () => {
        const s = await storm({ chat: "slack" });
        const claimedAt = new Date();
        await s.alert(await s.add(2), "monitorDown", { status: "claimed", attempts: 2, claimedAt });
        const rows = await s.alerts();
        const before = new Date(claimedAt.getTime() - 1);
        await Effect.runPromise(release(s.x.db, rows, before, "delivered"));
        expect(await s.states()).toEqual(["claimed 2"]);
        await Effect.runPromise(release(s.x.db, rows, claimedAt, "delivered"));
        expect(await s.states()).toEqual(["delivered 2"]);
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

    it("gives a location notice up after an hour of refusals too, and shows it before", async () => {
        const s = await storm({ pager: "pagerduty" }, { dispatch: { timer: false } });
        s.services.pager!.answer = () => limited(1000);
        const [{ orgId }] = await s.x.db.select().from(monitors);
        const at = Date.now();
        const place = { id: "l", orgId, name: "Paris", channelId: s.ids.pager, tokenHash: "x" };
        await s.x.db.insert(locations).values(place);
        await s.x.db.insert(outbox).values({
            id: "offline",
            eventId: "offline",
            listener: "notify-location",
            name: "uptime.locationOffline",
            payload: { orgId, locationId: "l", name: "Paris", since: at, at, upgrade: false },
            occurredAt: new Date(at),
            availableAt: new Date(at),
            status: "pending",
        });
        const row = async () => (await s.x.rows(outbox))[0] as any;
        await s.x.later(0);
        expect((await s.channel("pager")).lastFailure).toBeNull();
        for (let i = 0; i < 10; i++) await s.x.later(3 * 60_000);
        expect(await row()).toMatchObject({ status: "pending", attempts: 0 });
        expect((await s.channel("pager")).lastFailure).toMatchObject({
            reason: "answered HTTP 429",
            location: { id: "l" },
        });
        await s.x.later(31 * 60_000);
        expect((await row()).status).toBe("dead");
    });

    it("does not put back an alert that another server has taken over", async () => {
        const s = await storm({ hook: "webhook" });
        const claimed = { status: "claimed" as const, attempts: 2, claimedAt: new Date() };
        await s.alert(await s.add(1), "monitorDown", claimed);
        const [{ id }] = await s.alerts();
        const back = { at: Date.now(), counts: false };
        await Effect.runPromise(putBack(s.x.db, { id, attempts: 1 }, back));
        expect((await s.alerts())[0]).toMatchObject({ status: "claimed", attempts: 2 });
        await Effect.runPromise(putBack(s.x.db, { id, attempts: 2 }, back));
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
                takeWaiting(s.x.db, s.ids.chat!, new Date(), Date.now(), { speaker: "", least: 1 }),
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

    it("wakes the next one also when the one that was woken went along with others", async () => {
        const s = await storm({ hook: "webhook" });
        const all = await s.add(2);
        const later = { availableAt: new Date(Date.now() + 60_000) };
        await s.alert(all, "monitorDown", later, { channelId: s.ids.hook });
        const wake = () => Effect.runPromise(wakeOne(s.x.db, s.ids.hook!, Date.now()));
        expect(await wake()).toBeNumber();
        let other: Promise<unknown> | undefined;
        await s.x.db.transaction(async (tx: any) => {
            await tx.update(outbox).set({ status: "claimed" });
            // It waits for the lock, and finds nothing left to wake.
            other = wake();
            await Bun.sleep(300);
        });
        expect(await other).toBe("taken");
        expect(await wake()).toBe("nobody");
    });
    it("finds the next alerts fast among a thousand that wait", async () => {
        const s = await storm({ hook: "webhook" });
        const all = await s.add(1000);
        for (const part of [all.slice(0, 500), all.slice(500)])
            await s.alert(part, "monitorDown", {}, { channelId: s.ids.hook });
        const from = performance.now();
        const taken = await Effect.runPromise(
            takeWaiting(s.x.db, s.ids.hook!, new Date(), Date.now(), { most: 19 }),
        );
        expect(taken).toHaveLength(19);
        // Some 30 ms, and two seconds with a careless query.
        expect(performance.now() - from).toBeLessThan(1000);
    });

    it("gives waiting alerts to one of two servers", async () => {
        const s = await storm({ chat: "slack" });
        const { chat } = s.ids;
        await s.alert(await s.add(50), "monitorDown", {}, { channelId: chat });
        const other = await open({ databaseUrl: TEST_DATABASE_URL });
        const taken = await Promise.all(
            [s.x.db, other.db].map((db) =>
                Effect.runPromise(
                    takeWaiting(db, chat!, new Date(), Date.now(), { speaker: "", least: 1 }),
                ),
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

    it("does not repeat an alert for an hour to the services of an Apprise configuration that work", async () => {
        for (const answer of ["one fails", "no answer"]) {
            let calls = 0;
            const x = await open({
                notifier: Layer.succeed(Notifier, {
                    send: () => {
                        calls++;
                        const told = answer === "one fails" ? "some" : "maybe";
                        return Effect.fail(new NotifyFailed({ reason: answer, told }));
                    },
                }),
            });
            const a = await x.signUp();
            const config = { server: "https://apprise.test", key: "mine" };
            const { id } = await a.call("/api/uptime/channel", {
                name: "a",
                kind: "apprise",
                config,
            });
            const m = await x.addMonitor(a, { retries: 0, channelIds: [id] });
            x.world.down.add("https://site.test/");
            await a.call("/api/uptime/check", { id: m.id });
            await x.settle();
            expect(calls).toBe(8);
            expect((await x.rows(channels))[0].lastFailure).toMatchObject({ reason: answer });
        }
    });

    it("tells a configuration that failed in part from an Apprise server that fails", async () => {
        const send = async (config: Record<string, string>, status: number) => {
            const notifier = notifierLayer(
                fakeNet({}, () => true),
                async () => ({ status }),
            ).pipe(Layer.provide(Layer.succeed(Mailer, { send: () => Effect.void })));
            const target = { kind: "apprise" as const, config };
            const notice = downNotice({ id: "m", name: "a" }, "refused", NOW);
            return (
                await Effect.runPromise(
                    Effect.flatMap(Effect.service(Notifier), (n) => n.send(target, notice)).pipe(
                        Effect.flip,
                        Effect.provide(notifier),
                    ),
                )
            ).told;
        };
        const server = "https://apprise.test";
        expect(await send({ server, key: "k" }, 424)).toBe("some");
        expect(await send({ server, key: "k" }, 500)).toBeUndefined();
        expect(await send({ server, urls: "json://one.test" }, 424)).toBeUndefined();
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
