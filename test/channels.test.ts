import { describe, expect, it, spyOn } from "bun:test";
import { createHmac } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import postgres from "postgres";
import { CHANNEL_KINDS, CHANNEL_SPECS, PUBLIC_FIELDS } from "../web/shared/channel-kinds";
import { maskConfig, normalizeConfig, parseHeaderLines, renderTemplate } from "../src/channels";
import {
    Mailer,
    Notifier,
    downNotice,
    notifierLayer,
    outgoing,
    signWebhook,
    testNotice,
    upNotice,
    type ChannelTarget,
    type Notice,
    type Outgoing,
} from "../src/notify";
import { createMailer } from "../src/mail";
import { makePace } from "../src/pace";
import { channels, outbox } from "../src/schema";
import { describeDatabase, migrate, TEST_DATABASE_URL } from "./db";
import { crudOf, fakeNet, open } from "./helpers";

const AT = Date.UTC(2026, 0, 2, 3, 4, 5);
const monitor = { id: "m1", name: 'api "prod"', url: "https://api.test/" };
const down = downNotice(monitor, "HTTP 500", AT);
const up = upNotice(monitor, 120_000, AT + 1000);
const test = testNotice(AT);

const cfg = (kind: ChannelTarget["kind"], config: Record<string, string>): ChannelTarget => ({
    kind,
    config,
});
const only = (c: ChannelTarget, notice: Notice): Outgoing => {
    const out = outgoing(c, notice);
    expect(out).toHaveLength(1);
    return out[0]!;
};
const body = (o: Outgoing) => JSON.parse(o.body);
const JSON_TYPE = { "content-type": "application/json" };

describe("what each kind sends", () => {
    const text = '[DOWN] api "prod"\napi "prod" is down: HTTP 500';

    it("slack, mattermost, rocket.chat and google chat post text to their webhook", () => {
        for (const kind of ["slack", "mattermost", "rocketchat", "google_chat"] as const) {
            const o = only(cfg(kind, { url: "https://hooks.test/x" }), down);
            expect([o.url, o.method, o.headers]).toEqual([
                "https://hooks.test/x",
                "POST",
                JSON_TYPE,
            ]);
            expect(body(o)).toEqual({ text });
        }
    });

    it("discord posts content", () => {
        expect(body(only(cfg("discord", { url: "https://d.test/h" }), down))).toEqual({
            content: text,
        });
    });

    it("teams posts an adaptive card", () => {
        const o = only(cfg("teams", { url: "https://prod.logic.azure.test/w" }), down);
        expect(o.url).toBe("https://prod.logic.azure.test/w");
        const card = body(o);
        expect(card.type).toBe("message");
        expect(card.attachments[0].contentType).toBe("application/vnd.microsoft.card.adaptive");
        expect(card.attachments[0].content).toMatchObject({
            type: "AdaptiveCard",
            body: [
                { type: "TextBlock", text: '[DOWN] api "prod"' },
                { type: "TextBlock", text: 'api "prod" is down: HTTP 500' },
            ],
        });
    });

    it("telegram posts to the bot's sendMessage, with the topic when there is one", () => {
        const plain = only(cfg("telegram", { botToken: "123:ABC", chatId: "-100" }), down);
        expect([plain.url, plain.method, plain.headers]).toEqual([
            "https://api.telegram.org/bot123:ABC/sendMessage",
            "POST",
            JSON_TYPE,
        ]);
        expect(body(plain)).toEqual({ chat_id: "-100", text });
        const threaded = only(
            cfg("telegram", { botToken: "t", chatId: "-100", threadId: "7" }),
            down,
        );
        expect(body(threaded)).toEqual({ chat_id: "-100", text, message_thread_id: 7 });
    });

    it("pushover posts a form, and a recovery is never an emergency", () => {
        const c = cfg("pushover", { userKey: "U", appToken: "A", priority: "2" });
        const o = only(c, down);
        expect([o.url, o.method, o.headers]).toEqual([
            "https://api.pushover.net/1/messages.json",
            "POST",
            { "content-type": "application/x-www-form-urlencoded" },
        ]);
        expect(Object.fromEntries(new URLSearchParams(o.body))).toEqual({
            token: "A",
            user: "U",
            title: '[DOWN] api "prod"',
            message: 'api "prod" is down: HTTP 500',
            priority: "2",
            retry: "60",
            expire: "3600",
        });
        expect(Object.fromEntries(new URLSearchParams(only(c, up).body)).priority).toBe("0");
    });

    it("ntfy publishes JSON to the server's root, with a bearer token when it has one", () => {
        const o = only(
            cfg("ntfy", {
                server: "https://ntfy.sh",
                topic: "alerts",
                priority: "4",
                token: "tk_1",
            }),
            down,
        );
        expect([o.url, o.method, o.headers]).toEqual([
            "https://ntfy.sh",
            "POST",
            { ...JSON_TYPE, authorization: "Bearer tk_1" },
        ]);
        expect(body(o)).toMatchObject({ topic: "alerts", priority: 4, title: '[DOWN] api "prod"' });
        expect(only(cfg("ntfy", { server: "https://n.test", topic: "t" }), up).headers).toEqual(
            JSON_TYPE,
        );
    });

    it("gotify posts to /message with the app token in a header", () => {
        const o = only(
            cfg("gotify", { server: "https://g.test/sub", appToken: "AT", priority: "8" }),
            down,
        );
        expect([o.url, o.method, o.headers]).toEqual([
            "https://g.test/sub/message",
            "POST",
            { ...JSON_TYPE, "x-gotify-key": "AT" },
        ]);
        expect(body(o)).toEqual({
            title: '[DOWN] api "prod"',
            message: 'api "prod" is down: HTTP 500',
            priority: 8,
        });
    });

    it("matrix PUTs an m.room.message with a transaction id that names the notice", () => {
        const c = cfg("matrix", {
            homeserver: "https://m.test",
            roomId: "!room:m.test",
            accessToken: "syt",
        });
        const o = only(c, down);
        expect(o.method).toBe("PUT");
        expect(o.url).toBe(
            `https://m.test/_matrix/client/v3/rooms/${encodeURIComponent("!room:m.test")}/send/m.room.message/uk-monitor.down-m1-${AT}`,
        );
        expect(o.headers).toEqual({ ...JSON_TYPE, authorization: "Bearer syt" });
        expect(body(o)).toEqual({ msgtype: "m.text", body: text });
        expect(only(c, down).url).toBe(o.url);
        expect(only(c, up).url).not.toBe(o.url);
    });

    it("pagerduty triggers on down and resolves the same incident on up", () => {
        const c = cfg("pagerduty", { routingKey: "RK" });
        const trigger = only(c, down);
        expect([trigger.url, trigger.method, trigger.headers]).toEqual([
            "https://events.pagerduty.com/v2/enqueue",
            "POST",
            JSON_TYPE,
        ]);
        expect(body(trigger)).toMatchObject({
            routing_key: "RK",
            event_action: "trigger",
            dedup_key: "uptime-kit:m1",
            payload: {
                summary: 'api "prod" is down: HTTP 500',
                source: 'api "prod"',
                severity: "critical",
            },
        });
        expect(body(only(c, up))).toEqual({
            routing_key: "RK",
            event_action: "resolve",
            dedup_key: "uptime-kit:m1",
        });
    });

    it("a pagerduty test opens an incident and closes it again", () => {
        const out = outgoing(cfg("pagerduty", { routingKey: "RK" }), test);
        expect(out.map((o) => body(o).event_action)).toEqual(["trigger", "resolve"]);
        expect(new Set(out.map((o) => body(o).dedup_key)).size).toBe(1);
        expect(body(out[0]!).payload.severity).toBe("info");
    });

    it("closes the alert that a down notice replaces before it opens the new one, under one key", () => {
        const next = { ...down, replaces: true };
        const pager = outgoing(cfg("pagerduty", { routingKey: "RK" }), next).map(body);
        expect(pager.map((b) => b.event_action)).toEqual(["resolve", "trigger"]);
        expect(new Set(pager.map((b) => b.dedup_key)).size).toBe(1);
        const genie = outgoing(cfg("opsgenie", { apiKey: "GK", region: "us" }), next);
        expect(genie.map((o) => new URL(o.url).pathname)).toEqual([
            "/v2/alerts/uptime-kit%3Am1/close",
            "/v2/alerts",
        ]);
        const hook = body(only(cfg("webhook", { url: "https://x.test" }), next));
        expect(hook).toEqual(body(only(cfg("webhook", { url: "https://x.test" }), down)));
    });

    it("opsgenie creates an alert with an alias on down and closes it by alias on up, in its region", () => {
        const us = cfg("opsgenie", { apiKey: "GK", region: "us" });
        const create = only(us, down);
        expect([create.url, create.method, create.headers]).toEqual([
            "https://api.opsgenie.com/v2/alerts",
            "POST",
            { ...JSON_TYPE, authorization: "GenieKey GK" },
        ]);
        expect(body(create)).toMatchObject({
            alias: "uptime-kit:m1",
            priority: "P1",
            message: '[DOWN] api "prod"',
        });
        const close = only(us, up);
        expect(close.url).toBe(
            "https://api.opsgenie.com/v2/alerts/uptime-kit%3Am1/close?identifierType=alias",
        );
        expect(close.method).toBe("POST");
        expect(only(cfg("opsgenie", { apiKey: "GK", region: "eu" }), down).url).toBe(
            "https://api.eu.opsgenie.com/v2/alerts",
        );
        const t = outgoing(us, test);
        expect(t.map((o) => o.url.includes("/close"))).toEqual([false, true]);
    });

    it("every kind answers a down, an up and a test with a request, or mail", () => {
        const sample: Record<string, string> = {
            url: "https://h.test/x",
            email: "a@b.test",
            botToken: "t",
            chatId: "1",
            routingKey: "k",
            userKey: "u",
            appToken: "a",
            server: "https://s.test",
            topic: "t",
            homeserver: "https://m.test",
            roomId: "!r:m.test",
            accessToken: "t",
            apiKey: "k",
            key: "k",
        };
        for (const kind of CHANNEL_KINDS) {
            const config = Object.fromEntries(
                CHANNEL_SPECS[kind].fields.flatMap((f) =>
                    sample[f.name] ? [[f.name, sample[f.name]!]] : [],
                ),
            );
            const made = normalizeConfig(kind, config);
            expect(made.problem).toBeNull();
            for (const n of [down, up, test])
                expect(outgoing(cfg(kind, made.config!), n).length > 0).toBe(kind !== "email");
        }
    });
});

describe("apprise", () => {
    const server = "https://apprise.test";
    const reminder = downNotice(monitor, "HTTP 500 (still down)", AT, true);

    it("sends a down, reminder, up and test as failure, warning, success and info", () => {
        const c = cfg("apprise", { server, key: "team" });
        expect([down, reminder, up, test].map((n) => body(only(c, n)).type)).toEqual([
            "failure",
            "warning",
            "success",
            "info",
        ]);
        const o = only(c, down);
        expect([o.url, o.method]).toEqual([`${server}/notify/team`, "POST"]);
        expect(o.headers).toEqual({
            ...JSON_TYPE,
            accept: "application/json",
            "x-apprise-log-level": "warning",
        });
        expect(body(o)).toEqual({
            title: '[DOWN] api "prod"',
            body: 'api "prod" is down: HTTP 500',
            type: "failure",
            format: "text",
        });
    });

    it("sends a tag with a key, and the login as basic auth", () => {
        const o = only(cfg("apprise", { server, key: "team", tag: "ops", login: "me:pw" }), down);
        expect(body(o).tag).toBe("ops");
        expect(o.headers.authorization).toBe(`Basic ${Buffer.from("me:pw").toString("base64")}`);
    });

    it("sends each URL in a request of its own, so Apprise cannot skip one quietly", () => {
        const out = outgoing(cfg("apprise", { server, urls: "discord://1/a\nntfy://t" }), down);
        expect(out.map((o) => [o.url, body(o).urls])).toEqual([
            [`${server}/notify`, "discord://1/a"],
            [`${server}/notify`, "ntfy://t"],
        ]);
    });

    it("leaves the reminder mark out of the generic webhook", () => {
        const o = only(cfg("webhook", { url: "https://w.test" }), reminder);
        expect(body(o)).not.toHaveProperty("reminder");
    });

    it("wants a key or URLs, one of the two, each written so Apprise reads it", () => {
        const problem = (c: Record<string, string>) =>
            normalizeConfig("apprise", { server, ...c }).problem;
        expect(problem({})).toMatch(/one of the two/);
        expect(problem({ key: "k", urls: "ntfy://t" })).toMatch(/one of the two/);
        expect(problem({ urls: "ntfy://t", tag: "ops" })).toMatch(/tag only works/);
        for (const key of ["a/b", "../x", "a?b", "k".repeat(129)])
            expect(problem({ key })).toMatch(/configuration key holds/);
        for (const urls of [
            "not a url",
            "ntfy://a ntfy://b",
            "ntfy://a,ntfy://b",
            "json://h.test/ok;nope://TOKEN/x",
            "ntfy://a;,;ntfy://b",
            "ntfy://a\u001cntfy://b",
            "ntfy://a\u0085ntfy://b",
            "my+ntfy://t",
            "ntfy://a;İntfy://b",
            Array(21).fill("ntfy://t").join("\n"),
        ])
            expect(problem({ urls })).toMatch(/one Apprise URL per line/);
        expect(
            problem({ urls: " ntfy://t \r\n\nmailto://u:p@x.test?to=a@x.test,b@x.test;c@x.test" }),
        ).toBeNull();
        expect(problem({ key: "k", login: "nocolon" })).toMatch(/user:password/);
        for (const bad of ["https://me:pw@a.test", "https://a.test/?token=x"])
            expect(normalizeConfig("apprise", { server: bad, key: "k" }).problem).toMatch(
                /without a login/,
            );
        expect(normalizeConfig("apprise", { key: "k" }).problem).toMatch(/is required/);
    });

    it("swaps a saved key for URLs, and back, when the other is given", () => {
        const saved = { server, key: "SAVEDKEY", tag: "ops" };
        expect(normalizeConfig("apprise", { server, urls: "ntfy://t" }, saved).config).toEqual({
            server,
            urls: "ntfy://t",
        });
        expect(
            normalizeConfig("apprise", { server, key: "new" }, { urls: "ntfy://t" }).config,
        ).toEqual({
            server,
            key: "new",
        });
        expect(normalizeConfig("apprise", { server }, saved).config).toEqual(saved);
    });

    it("asks for the key or URLs again for a new server, and offers to drop only the login", () => {
        const saved = { server, login: "me:pw" };
        for (const [kept, name] of [
            [{ key: "team" }, "configuration key"],
            [{ urls: "ntfy://t" }, "Apprise URLs"],
        ] as const)
            expect(
                normalizeConfig("apprise", { server: "https://b.test" }, { ...saved, ...kept })
                    .problem,
            ).toBe(
                `Enter the ${name} and the login again: the server address changed. Or remove what is optional (in the API, send "login": "").`,
            );
    });

    it("shows a key and URLs only as hints", () => {
        const masked = maskConfig({
            server,
            key: "SECRETKEY1234",
            tag: "ops",
            urls: "discord://123/SECRETTOKEN\nmailto://u:SECRETPASS@x.test",
            login: "admin:SECRETLOGIN",
        });
        expect(masked).toEqual({
            server,
            key: "…1234",
            tag: "ops",
            urls: "discord://…, mailto://…",
            login: "…OGIN",
        });
    });

    const answer = async (
        channel: ChannelTarget,
        reply: (sent: { urls?: string }) => { status: number; body: string },
        notice: Notice = test,
    ) => {
        const seen: { urls?: string; readBody?: boolean }[] = [];
        const result = await Effect.runPromise(
            Effect.gen(function* () {
                return yield* (yield* Notifier).send(channel, notice);
            }).pipe(
                Effect.provide(
                    notifierLayer(
                        fakeNet({}, () => true),
                        async (_net, _url, options) => {
                            const sent = JSON.parse(options.body!);
                            seen.push({ urls: sent.urls, readBody: options.readBody });
                            return reply(sent);
                        },
                    ).pipe(Layer.provide(Layer.succeed(Mailer, { send: () => Effect.void }))),
                ),
                Effect.result,
            ),
        );
        return { seen, reason: result._tag === "Failure" ? result.failure.reason : null };
    };
    const byKey = cfg("apprise", { server, key: "SECRETKEY" });
    const ok = { status: 200, body: '{"error":null,"details":[]}' };

    const warning = (line: string) => ({
        status: 200,
        body: JSON.stringify({ error: null, details: [["WARNING", "t", line]] }),
    });

    it("passes a test only on a clean 200 from Apprise", async () => {
        expect((await answer(byKey, () => ok)).reason).toBeNull();
        // Older servers ignore the log level and send every line.
        const chatty = '{"error":null,"details":[["INFO","t","Notifying 1 service(s)."]]}';
        expect((await answer(byKey, () => ({ status: 200, body: chatty }))).reason).toBeNull();
        // Wordings from Apprise 2.4.0.
        for (const harmless of [
            "Unknown timezone specified: Mars/Base",
            'Ignored invalid timezone "Mars/Base"',
            'Ignored invalid body_format "nope"',
            'Invalid asset key "colour".',
            "Template entry 'x' is defined but not referenced by a service entry.",
            "Invalid retry value specified (x); using default",
            "Matrix E2EE automatic device verification did not complete; continuing without confirming device trust.",
            "Discord payload trimmed to stay within the configured payload_max_size of 10 characters.",
            "Unsupported overflow mode specified 'nope'",
            "Unsupported format specified 'nope'",
            "The specified Bark sound (nope) was not found",
            "Attempt 1/2 for 'JSON' failed; trying again.",
            "Discord rate limiting in effect; blocking for 11.40 second(s)",
            "Matrix server requested we throttle back 500ms; retries left 1.",
        ])
            expect((await answer(byKey, () => warning(harmless))).reason).toBeNull();
        for (const skipped of [
            "Invalid URL discord.com/SECRETTOKEN/x, entry #2",
            "Unsupported URL, entry #2",
            "Unsupported Apprise YAML entry #2",
            "An invalid Apprise schema (nope) in YAML configuration entry #2, item #1",
            "Including file:// based configuration is prohibited. Ignoring URL file://SECRETTOKEN",
            "Failed to load Apprise configuration from https://SECRETTOKEN/",
            "Unparseable tag assignment - no group(s) on line 3",
            "No assignment for group ops, entry #1",
            "You can not specify a retry count as part of a service tag on line 2; use ?retry=N in the URL instead.",
            "You can not specify a retry count as part of a service tag (YAML entry #2, item #1); use the 'retry:' key instead.",
            "A json:// entry was skipped; it is waiting on a configuration value",
            "Matrix server requested we throttle back, but our retry budget is exhausted; giving up.",
            // That person gets nothing, so a test must say so.
            "Dropped invalid Carbon Copy email (nope) specified.",
            "Dropped invalid Postmark Blind Carbon Copy email (nope) specified.",
            "Something a later Apprise might say",
        ]) {
            const { reason } = await answer(byKey, () => warning(skipped));
            expect(reason).toBe(
                "answered HTTP 200, but Apprise reported an error or skipped an entry",
            );
        }
        const failures = [
            [204, ""],
            [400, '{"error":"bad"}'],
            [401, ""],
            [404, '{"error":"There was no configuration found"}'],
            [424, '{"error":"One or more notification could not be sent"}'],
            [200, '{"error":null,"details":[["ERROR","t","Unparseable URL nope://SECRETTOKEN"]]}'],
            [200, '{"error":"SECRETTOKEN"}'],
            [200, "<html>Sign in</html>"],
            [200, "[]"],
        ] as const;
        for (const [status, text] of failures) {
            const { reason } = await answer(byKey, () => ({ status, body: text }));
            expect(reason).toStartWith(`answered HTTP ${status}`);
            expect(reason).not.toContain("SECRET");
        }
    });

    it("counts an alert Apprise took as sent, whatever it warned about", async () => {
        const skipped = warning("A json:// entry was skipped; SECRETTOKEN");
        const error = '{"error":null,"details":[["ERROR","t","Unparseable URL nope://x"]]}';
        for (const reply of [skipped, { status: 200, body: error }])
            expect((await answer(byKey, () => reply, down)).reason).toBeNull();
        for (const [status, text] of [
            [424, "{}"],
            [200, "<html>Sign in</html>"],
        ] as const)
            expect((await answer(byKey, () => ({ status, body: text }), down)).reason).toStartWith(
                `answered HTTP ${status}`,
            );
    });

    it("gives one Apprise request all the time its channel has", async () => {
        let reply!: (value: { status: number; body: string }) => void;
        const slow = notifierLayer(
            fakeNet({}, () => true),
            () => new Promise((resolve) => void (reply = resolve)),
        ).pipe(Layer.provide(Layer.succeed(Mailer, { send: () => Effect.void })));
        const result = await Effect.runPromise(
            Effect.gen(function* () {
                const sending = yield* Effect.forkChild(
                    Effect.result((yield* Notifier).send(byKey, down)),
                );
                // A Discord rate limit: Apprise waits about 11 seconds and then delivers.
                yield* TestClock.adjust("12 seconds");
                reply(ok);
                return yield* Fiber.join(sending);
            }).pipe(Effect.provide(slow), Effect.provide(TestClock.layer())),
        );
        expect(result._tag).toBe("Success");
    });

    it("tries every URL, and says which failed without naming it", async () => {
        const urls = "ntfy://SECRETONE\nntfy://SECRETTWO\nntfy://SECRETTHREE";
        const { seen, reason } = await answer(cfg("apprise", { server, urls }), (sent) =>
            sent.urls === "ntfy://SECRETTHREE" ? ok : { status: 424, body: "{}" },
        );
        expect(seen).toHaveLength(3);
        expect(seen.every((s) => s.readBody)).toBe(true);
        expect(reason).toBe(
            "URL 1: answered HTTP 424: a service failed, or no tag matched; URL 2: answered HTTP 424: a service failed, or no tag matched",
        );
    });
});

describe("the generic webhook", () => {
    const base = { url: "https://w.test/hook" };

    it("sends the standard notice by default", () => {
        const o = only(cfg("webhook", base), down);
        expect(o.headers).toEqual(JSON_TYPE);
        expect(JSON.parse(o.body)).toEqual(JSON.parse(JSON.stringify(down)));
    });

    it("adds custom headers", () => {
        const o = only(cfg("webhook", { ...base, headers: "X-Token: abc\nX-Env:prod" }), down);
        expect(o.headers).toEqual({ ...JSON_TYPE, "x-token": "abc", "x-env": "prod" });
    });

    it("fills a JSON body template, escaping what the values hold", () => {
        const template =
            '{"text": "{{monitor.name}} is {{status}} ({{event}}): {{message}}", "url": "{{monitor.url}}", "at": "{{time}}"}';
        const o = only(cfg("webhook", { ...base, bodyTemplate: template }), down);
        expect(body(o)).toEqual({
            text: 'api "prod" is down (monitor.down): api "prod" is down: HTTP 500',
            url: "https://api.test/",
            at: "2026-01-02T03:04:05.000Z",
        });
        expect(body(only(cfg("webhook", { ...base, bodyTemplate: template }), up)).text).toContain(
            "is up (monitor.up)",
        );
        expect(
            body(only(cfg("webhook", { ...base, bodyTemplate: template }), test)).text,
        ).toContain("is test");
    });

    it("signs the exact body with the standard-webhooks scheme", () => {
        const secret = `whsec_${Buffer.from("k".repeat(32)).toString("base64")}`;
        const o = only(cfg("webhook", { ...base, secret }), down);
        const id = o.headers["webhook-id"]!;
        const ts = o.headers["webhook-timestamp"]!;
        expect(id).toBe(`monitor.down-m1-${AT}`);
        expect(ts).toBe(String(Math.floor(AT / 1000)));
        const expected = createHmac("sha256", Buffer.from("k".repeat(32)))
            .update(`${id}.${ts}.${o.body}`)
            .digest("base64");
        expect(o.headers["webhook-signature"]).toBe(`v1,${expected}`);
        expect(signWebhook(secret, id, Number(ts), o.body)).toBe(`v1,${expected}`);
        expect(signWebhook(secret, id, Number(ts), o.body + " ")).not.toBe(`v1,${expected}`);
        expect(only(cfg("webhook", base), down).headers["webhook-signature"]).toBeUndefined();
    });

    it("renders placeholders and parses header lines", () => {
        expect(
            renderTemplate('{"a":"{{ monitor.name }}","b":"{{unknown}}"}', {
                "monitor.name": 'x"y',
            }),
        ).toBe('{"a":"x\\"y","b":"{{unknown}}"}');
        expect(parseHeaderLines("A: 1\n\nB:2:3")).toEqual([
            ["A", "1"],
            ["B", "2:3"],
        ]);
        expect(parseHeaderLines("no colon")).toBeNull();
        expect(parseHeaderLines("Host: evil")).toBeNull();
        expect(parseHeaderLines("Content-Length: 1")).toBeNull();
    });
});

describe("settings", () => {
    it("fills defaults, drops what the kind does not know and trims addresses", () => {
        expect(normalizeConfig("ntfy", { topic: " alerts ", junk: "x" }).config).toEqual({
            server: "https://ntfy.sh",
            topic: "alerts",
            priority: "3",
        });
        expect(normalizeConfig("slack", { url: "https://hooks.test/x///" }).config).toEqual({
            url: "https://hooks.test/x",
        });
        expect(normalizeConfig("opsgenie", { apiKey: "k" }).config).toEqual({
            apiKey: "k",
            region: "us",
        });
    });

    it("says what is missing or wrong", () => {
        expect(normalizeConfig("telegram", { chatId: "1" }).problem).toBe("Bot token is required");
        expect(normalizeConfig("email", { email: "nope" }).problem).toMatch(/email address/);
        expect(normalizeConfig("opsgenie", { apiKey: "k", region: "mars" }).problem).toMatch(
            /choices/,
        );
        expect(
            normalizeConfig("webhook", { url: "https://w.test", bodyTemplate: "{nope" }).problem,
        ).toMatch(/valid JSON/);
        expect(
            normalizeConfig("webhook", { url: "https://w.test", headers: "bad header" }).problem,
        ).toMatch(/Name: value/);
        expect(
            normalizeConfig("webhook", {
                url: "https://w.test",
                bodyTemplate: '{"m": "{{message}}"}',
            }).problem,
        ).toBeNull();
    });

    it("keeps a saved secret when the form leaves it empty, and never takes a signing secret from a client", () => {
        const kept = normalizeConfig(
            "telegram",
            { botToken: "", chatId: "2" },
            { botToken: "SAVED", chatId: "1" },
        );
        expect(kept.config).toEqual({ botToken: "SAVED", chatId: "2" });
        const hook = normalizeConfig(
            "webhook",
            { url: "https://w.test", secret: "whsec_client" },
            { secret: "whsec_mine" },
        );
        expect(hook.config!.secret).toBe("whsec_mine");
        expect(
            normalizeConfig("webhook", { url: "https://w.test", secret: "whsec_client" }).config!
                .secret,
        ).toBeUndefined();
    });

    it("a setting is secret or public by its name everywhere, so masking by name is safe", () => {
        const byName = new Map<string, Set<boolean>>();
        for (const kind of CHANNEL_KINDS)
            for (const f of CHANNEL_SPECS[kind].fields)
                byName.set(f.name, (byName.get(f.name) ?? new Set()).add(f.secret === true));
        for (const [name, kinds] of byName) expect([name, kinds.size]).toEqual([name, 1]);
        expect(PUBLIC_FIELDS.has("url")).toBe(false);
        expect(PUBLIC_FIELDS.has("secret")).toBe(false);
    });

    it("masks every secret: a host, a few characters, never the value", () => {
        const masked = maskConfig({
            url: "https://hooks.slack.test/services/T0/B0/SECRETSECRET",
            email: "ops@example.com",
            headers: "Authorization: Bearer TOPSECRETVALUE\nX-Env: prod",
            botToken: "123456:ABCDEFSECRETTOKEN",
            routingKey: "short",
            secret: "whsec_VERYSECRETKEY",
            chatId: "-100123",
            topic: "alerts",
            unknownThing: "SECRETLEAK1234",
        });
        expect(masked).toEqual({
            url: "https://hooks.slack.test/…",
            email: "o***@example.com",
            headers: "Authorization, X-Env",
            botToken: "…OKEN",
            routingKey: "…",
            secret: "…2KEY".replace("2", "T"),
            chatId: "-100123",
            topic: "alerts",
            unknownThing: "…1234",
        });
        const text = JSON.stringify(masked);
        for (const leak of ["SECRETSECRET", "TOPSECRET", "ABCDEF", "VERYSECRET", "SECRETLEAK"])
            expect(text).not.toContain(leak);
    });
});

describe("sending", () => {
    const MailerFake = Layer.succeed(Mailer, { send: () => Effect.void });
    const run = (
        net: Parameters<typeof notifierLayer>[0],
        channel: ChannelTarget,
        notice: Notice,
        status = 200,
    ) => {
        const seen: Outgoing[] = [];
        return Effect.runPromise(
            Effect.gen(function* () {
                return yield* (yield* Notifier).send(channel, notice);
            }).pipe(
                Effect.provide(
                    notifierLayer(net, async (_net, url, options) => {
                        seen.push({
                            url,
                            method: options.method as "POST",
                            headers: options.headers!,
                            body: options.body!,
                        });
                        return { status };
                    }).pipe(Layer.provide(MailerFake)),
                ),
                Effect.result,
            ),
        ).then((result) => ({ result, seen }));
    };
    const net = fakeNet({}, () => true);

    it("sends a pagerduty test as a trigger and a resolve, in order", async () => {
        const { result, seen } = await run(net, cfg("pagerduty", { routingKey: "RK" }), test);
        expect(result._tag).toBe("Success");
        expect(seen.map((o) => body(o).event_action)).toEqual(["trigger", "resolve"]);
    });

    it("stops at the first request that fails, and names neither the address nor a key in the reason", async () => {
        const { result, seen } = await run(net, cfg("opsgenie", { apiKey: "GENIEKEY" }), test, 403);
        expect(seen).toHaveLength(1);
        expect(result._tag).toBe("Failure");
        const reason = (result as any).failure.reason as string;
        expect(reason).toBe("answered HTTP 403");
        expect(reason).not.toContain("GENIEKEY");
    });

    it("sends email through the mailer, not the network", async () => {
        const mails: unknown[] = [];
        await Effect.runPromise(
            Effect.gen(function* () {
                yield* (yield* Notifier).send(cfg("email", { email: "ops@example.com" }), down);
            }).pipe(
                Effect.provide(
                    notifierLayer(net, async () => {
                        throw new Error("no network for mail");
                    }).pipe(
                        Layer.provide(
                            Layer.succeed(Mailer, {
                                send: (m) => Effect.sync(() => void mails.push(m)),
                            }),
                        ),
                    ),
                ),
            ),
        );
        expect(mails).toEqual([
            {
                to: "ops@example.com",
                subject: '[DOWN] api "prod"',
                text: 'api "prod" is down: HTTP 500',
            },
        ]);
    });
});

describeDatabase("channels in a running app", () => {
    const setup = async (options: Parameters<typeof open>[0] = {}) => {
        const x = await open(options);
        const a = await x.signUp();
        return { x, a };
    };

    it("never returns a secret on a read, whatever the kind, and keeps it when an update leaves it empty", async () => {
        const { x, a } = await setup();
        const made = await a.call("/api/uptime/channel", {
            name: "tg",
            kind: "telegram",
            config: { botToken: "123456:SUPERSECRETTOKEN", chatId: "-100" },
        });
        const hook = await a.call("/api/uptime/channel", {
            name: "hook",
            kind: "webhook",
            config: {
                url: "https://w.test/hooks/PATHSECRET?k=QUERYSECRET",
                headers: "Authorization: Bearer HEADERSECRET",
            },
        });
        const reads = [
            JSON.stringify(made),
            JSON.stringify(await a.call("/api/uptime/channel/query", {})),
            JSON.stringify(await a.call(`/api/uptime/channel/${made.id}`)),
        ].join("");
        for (const leak of ["SUPERSECRET", "PATHSECRET", "QUERYSECRET", "HEADERSECRET"])
            expect(reads).not.toContain(leak);
        expect(await a.call("/api/uptime/channel/query", {})).toMatchObject({
            items: expect.arrayContaining([
                expect.objectContaining({
                    id: made.id,
                    config: { botToken: "…OKEN", chatId: "-100" },
                    sendOnRecovery: true,
                }),
                expect.objectContaining({
                    id: hook.id,
                    config: { url: "https://w.test/…", headers: "Authorization" },
                }),
            ]),
        });
        const res = await crudOf(a, "channel").update(made.id, {
            config: { botToken: "", chatId: "-200" },
        });
        expect(res.status).toBe(200);
        const [row] = (await x.rows(channels)).filter((r: any) => r.id === made.id);
        expect(row.config).toEqual({ botToken: "123456:SUPERSECRETTOKEN", chatId: "-200" });
    });

    it("refuses settings that do not fit the kind, and addresses the server may not call", async () => {
        const { a } = await setup({
            net: fakeNet(
                { "ntfy.internal": ["10.0.0.9"], "ok.test": ["93.184.216.34"] },
                (ip) => !ip.startsWith("10.") && !ip.startsWith("127."),
            ),
        });
        const create = async (kind: string, config: Record<string, string>) =>
            (await a.raw("/api/uptime/channel", { name: "c", kind, config })).status;
        expect(await create("telegram", { chatId: "1" })).toBe(400);
        expect(await create("ntfy", { topic: "t", server: "http://ntfy.internal" })).toBe(400);
        expect(await create("ntfy", { topic: "t", server: "http://127.0.0.1:9" })).toBe(400);
        expect(
            await create("matrix", {
                homeserver: "http://10.0.0.1",
                roomId: "!r:x",
                accessToken: "t",
            }),
        ).toBe(400);
        expect(await create("ntfy", { topic: "t", server: "https://ok.test" })).toBe(200);
        expect(await create("ntfy", { topic: "t" })).toBe(200);
        expect(await create("nope", { url: "https://ok.test" })).toBe(400);
    });

    it("allows a self-hosted server on a private network when the install allows it", async () => {
        const { a } = await setup({ net: fakeNet({ "ntfy.internal": ["10.0.0.9"] }, () => true) });
        const made = await a.raw("/api/uptime/channel", {
            name: "n",
            kind: "ntfy",
            config: { topic: "t", server: "http://ntfy.internal" },
        });
        expect(made.status).toBe(200);
    });

    it("guards an apprise server's address like a webhook's, and never shows its key or URLs", async () => {
        const { x, a } = await setup({
            net: fakeNet(
                { "apprise.internal": ["10.0.0.9"], "ok.test": ["93.184.216.34"] },
                (ip) => !ip.startsWith("10.") && !ip.startsWith("127."),
            ),
        });
        const create = (config: Record<string, string>) =>
            a.raw("/api/uptime/channel", { name: "a", kind: "apprise", config });
        for (const server of ["http://apprise.internal:8000", "http://127.0.0.1:8000"])
            expect((await create({ server, key: "k" })).status).toBe(400);
        const refused = await create({
            server: "https://ok.test",
            urls: "discord://1/SECRETTOKEN oops",
        });
        expect(refused.status).toBe(400);
        expect(await refused.text()).not.toContain("SECRETTOKEN");

        const made = await a.call("/api/uptime/channel", {
            name: "a",
            kind: "apprise",
            config: { server: "https://ok.test/", urls: "discord://1/SECRETTOKEN" },
        });
        const reads = [
            JSON.stringify(made),
            JSON.stringify(await a.call("/api/uptime/channel/query", {})),
            JSON.stringify(await a.call(`/api/uptime/channel/${made.id}`)),
        ].join("");
        expect(reads).not.toContain("SECRETTOKEN");

        const swapped = await crudOf(a, "channel").update(made.id, {
            config: { server: "https://ok.test", key: "SECRETKEY1234" },
        });
        expect(swapped.status).toBe(200);
        const [row] = (await x.rows(channels)).filter((r: any) => r.id === made.id);
        expect(row.config).toEqual({ server: "https://ok.test", key: "SECRETKEY1234" });
    });

    it("a webhook's signing secret is made on request, returned once, and shown after as a hint", async () => {
        const { x, a } = await setup();
        const hook = await a.call("/api/uptime/channel", {
            name: "h",
            kind: "webhook",
            config: { url: "https://w.test/h" },
        });
        const { secret } = await a.call("/api/uptime/rotate-channel-secret", { id: hook.id });
        expect(secret).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
        const read = JSON.stringify(await a.call(`/api/uptime/channel/${hook.id}`));
        expect(read).not.toContain(secret);
        expect(read).toContain(secret.slice(-4));
        const [row] = (await x.rows(channels)).filter((r: any) => r.id === hook.id);
        expect(row.config.secret).toBe(secret);
        await crudOf(a, "channel").update(hook.id, {
            config: { headers: "X-Env: prod", secret: "whsec_mine" },
        });
        const [after] = (await x.rows(channels)).filter((r: any) => r.id === hook.id);
        expect(after.config).toEqual({ url: "https://w.test/h", headers: "X-Env: prod", secret });
        const slack = await a.call("/api/uptime/channel", {
            name: "s",
            kind: "slack",
            config: { url: "https://hooks.test/s" },
        });
        expect((await a.raw("/api/uptime/rotate-channel-secret", { id: slack.id })).status).toBe(
            400,
        );
    });

    it("tells channels of an organization apart: another's cannot be signed", async () => {
        const { x, a } = await setup();
        const b = await x.signUp();
        const hook = await a.call("/api/uptime/channel", {
            name: "h",
            kind: "webhook",
            config: { url: "https://w.test/h" },
        });
        expect((await b.raw("/api/uptime/rotate-channel-secret", { id: hook.id })).status).toBe(
            404,
        );
    });

    it("with sendOnRecovery off, a down is sent and the recovery is not; the others still hear both", async () => {
        const { x, a } = await setup();
        const quiet = await a.call("/api/uptime/channel", {
            name: "quiet",
            kind: "slack",
            config: { url: "https://hooks.test/quiet" },
            sendOnRecovery: false,
        });
        const loud = await a.call("/api/uptime/channel", {
            name: "loud",
            kind: "slack",
            config: { url: "https://hooks.test/loud" },
        });
        const m = await x.addMonitor(a, { retries: 0, channelIds: [quiet.id, loud.id] });
        x.world.down.add("https://site.test/");
        await a.call("/api/uptime/check", { id: m.id });
        await x.settle();
        x.world.down.clear();
        await a.call("/api/uptime/check", { id: m.id });
        await x.settle();
        expect(x.notifier.sent.map((s) => [s.target, s.notice.event]).sort()).toEqual([
            ["https://hooks.test/loud", "monitor.down"],
            ["https://hooks.test/loud", "monitor.up"],
            ["https://hooks.test/quiet", "monitor.down"],
        ]);
        expect(x.notifier.sent[0]!.notice.monitor).toMatchObject({ url: "https://site.test/" });
    });

    it("sends a test through the real notifier to the channel's address", async () => {
        const seen: Outgoing[] = [];
        const { a } = await setup({
            notifier: notifierLayer(
                fakeNet({}, () => true),
                async (_n, url, o) => {
                    seen.push({
                        url,
                        method: o.method as "POST",
                        headers: o.headers!,
                        body: o.body!,
                    });
                    return { status: 204 };
                },
            ).pipe(Layer.provide(Layer.succeed(Mailer, { send: () => Effect.void }))),
        });
        const c = await a.call("/api/uptime/channel", {
            name: "g",
            kind: "gotify",
            config: { server: "https://g.test", appToken: "TOKEN1234" },
        });
        expect(await a.call("/api/uptime/test-channel", { id: c.id })).toEqual({
            ok: true,
            error: null,
        });
        expect(seen.map((o) => [o.url, o.headers["x-gotify-key"], body(o).title])).toEqual([
            ["https://g.test/message", "TOKEN1234", "[TEST] Wakebird"],
        ]);
    });
});

describeDatabase("a delivery that fails", () => {
    it("says why in the outbox and the log for every kind, and gives away no secret", async () => {
        const configs: Record<string, Record<string, string>> = {};
        for (const kind of CHANNEL_KINDS)
            configs[kind] = Object.fromEntries(
                CHANNEL_SPECS[kind].fields.map((f) => [
                    f.name,
                    f.choices
                        ? f.fallback!
                        : f.input === "url"
                          ? `https://SECRET-${f.name}.test/SECRET?k=SECRET`
                          : f.input === "email"
                            ? "SECRET-ops@example.com"
                            : f.name === "headers"
                              ? "Authorization: Bearer SECRET"
                              : f.name === "bodyTemplate"
                                ? '{"token":"SECRET"}'
                                : `SECRET-${f.name}`,
                ]),
            );
        // Apprise takes a key or URLs, never both, and no query in its address: one channel for each.
        const login = "SECRET-user:SECRET-password";
        const server = "https://SECRET-server.test/SECRET";
        configs.apprise = { server, key: "SECRET-key", tag: "SECRET-tag", login };
        const urls = "json://SECRET-one.test/SECRET\njson://SECRET-two.test/SECRET";
        const listed = { server, urls, login };
        const mailer = createMailer({
            db: null,
            secret: "s".repeat(40),
            net: fakeNet({ "mail.test": ["93.184.216.34"] }, () => true),
            selfHosted: false,
            env: { SMTP_URL: "smtp://u:XYZZY@mail.test", MAIL_FROM: "a@b.co" },
            createTransport: (() => ({
                sendMail: async (m: { to: string }) => {
                    throw Object.assign(new Error(`550 5.1.1 no such\0user <${m.to}> XYZZY`), {
                        response: `550 5.1.1 no such\0user <${m.to}> XYZZY`,
                        command: "RCPT TO",
                    });
                },
                close() {},
            })) as never,
        });
        const x = await open({
            // The worst a request error could say: everything that was sent.
            notifier: notifierLayer(
                fakeNet({}, () => true),
                async (_net, url, options) => {
                    throw Object.assign(new Error(`${url} ${JSON.stringify(options)}`), {
                        code: "ECONNREFUSED",
                    });
                },
            ).pipe(Layer.provide(mailer.layer)),
        });
        const a = await x.signUp();
        const channelIds: string[] = [];
        for (const kind of CHANNEL_KINDS) {
            const made = await a.call("/api/uptime/channel", {
                name: `to ${kind}`,
                kind,
                config: configs[kind],
            });
            channelIds.push(made.id);
            if (kind === "webhook")
                await a.call("/api/uptime/rotate-channel-secret", { id: made.id });
        }
        const list = { name: "to a list", kind: "apprise", config: listed };
        channelIds.push((await a.call("/api/uptime/channel", list)).id);
        const [hook] = (await x.rows(channels)).filter((r: any) => r.kind === "webhook");
        const logged: string[] = [];
        const keep = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
        const spies = (["log", "warn", "error"] as const).map((level) =>
            spyOn(console, level).mockImplementation(keep),
        );
        try {
            const m = await x.addMonitor(a, { retries: 0, channelIds });
            x.world.down.add("https://site.test/");
            await a.call("/api/uptime/check", { id: m.id });
            await x.settle();
        } finally {
            for (const spy of spies) spy.mockRestore();
        }
        const errors = (await x.rows(outbox))
            .filter((r: any) => r.listener === "notify")
            .map((r: any) => r.lastError as string);
        expect(errors).toHaveLength(1);
        for (const kind of CHANNEL_KINDS)
            expect(errors[0]).toContain(
                kind === "email"
                    ? "to email: the mail server refused the recipient (550 5.1.1, no such mailbox)"
                    : `to ${kind}: the request failed (ECONNREFUSED)`,
            );
        for (const url of [1, 2])
            expect(errors[0]).toContain(`to a list URL ${url}: the request failed (ECONNREFUSED)`);
        expect(logged.join("\n")).toContain("to slack: the request failed (ECONNREFUSED)");
        const kept = (await crudOf(a, "channel").list()).map((c) => c.lastFailure?.reason);
        expect(kept.filter((reason) => typeof reason === "string")).toHaveLength(channelIds.length);
        for (const written of [errors[0]!, logged.join("\n"), kept.join("\n")]) {
            expect(written).not.toContain("SECRET");
            expect(written).not.toContain("XYZZY");
            expect(written).not.toContain(hook.config.secret);
        }
    });
});

describeDatabase("an Apprise warning on a real alert", () => {
    it("neither repeats the alert nor hides: one line in the log, without secrets", async () => {
        const seen: string[] = [];
        const skipped = [["WARNING", "t", "A json:// entry was skipped: json://SECRET@x.test"]];
        const x = await open({
            notifier: notifierLayer(
                fakeNet({}, () => true),
                async (_net, url) => {
                    seen.push(url);
                    return {
                        status: 200,
                        body: JSON.stringify({ error: null, details: skipped }),
                    };
                },
            ).pipe(Layer.provide(Layer.succeed(Mailer, { send: () => Effect.void }))),
        });
        const a = await x.signUp();
        const config = { server: "https://apprise.test", key: "SECRETKEY" };
        const made = await a.call("/api/uptime/channel", { name: "ops", kind: "apprise", config });
        const logged: string[] = [];
        const keep = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
        const spies = (["log", "warn", "error"] as const).map((level) =>
            spyOn(console, level).mockImplementation(keep),
        );
        try {
            const m = await x.addMonitor(a, { retries: 0, channelIds: [made.id] });
            x.world.down.add("https://site.test/");
            await a.call("/api/uptime/check", { id: m.id });
            await x.settle();
        } finally {
            for (const spy of spies) spy.mockRestore();
        }
        expect(seen).toHaveLength(1);
        const rows = (await x.rows(outbox)).filter((r: any) => r.listener === "notify");
        expect(rows.map((r: any) => r.lastError)).toEqual([null]);
        expect(logged.filter((line) => line.includes('channel "ops"'))).toHaveLength(1);
        expect(logged.join("\n")).not.toContain("SECRET");
        expect((await a.call("/api/uptime/test-channel", { id: made.id })).ok).toBe(false);
    });
});

describeDatabase("migration 0007", () => {
    it("turns each existing channel's target into the config its kind needs, and keeps it sending", async () => {
        const url = new URL(TEST_DATABASE_URL!);
        // Named after this run's database, so two runs on one server do not clash. Postgres cuts a name at 63 bytes.
        const name = `${url.pathname.slice(1).slice(0, 53)}_migration`;
        const admin = new URL(url);
        admin.pathname = "/postgres";
        const root = postgres(admin.toString(), { max: 1 });
        // Emptied, not dropped: DROP DATABASE waits for a checkpoint of the whole server, over a minute on a busy machine.
        const found = await root`SELECT 1 FROM pg_database WHERE datname = ${name}`;
        if (found.length === 0) await root.unsafe(`CREATE DATABASE "${name}"`);
        await root.end();
        const scratch = new URL(url);
        scratch.pathname = `/${name}`;
        const sql = postgres(scratch.toString(), { max: 1 });
        await sql.unsafe("DROP SCHEMA IF EXISTS public, drizzle CASCADE; CREATE SCHEMA public");
        const dir = mkdtempSync(join(tmpdir(), "uptime-migrations-"));
        try {
            cpSync(join(import.meta.dir, "../drizzle"), dir, { recursive: true });
            const later = mkdtempSync(join(tmpdir(), "uptime-migrations-later-"));
            const held = readdirSync(dir).sort().slice(7);
            for (const folder of held) renameSync(join(dir, folder), join(later, folder));
            const apply = async () => {
                await migrate(scratch.toString(), dir);
            };
            await apply();
            await sql`INSERT INTO organization (id, name, slug, created_at) VALUES ('o1', 'Org', 'org', now())`;
            await sql`INSERT INTO channels (id, org_id, name, kind, target, created_at) VALUES
                ('c1', 'o1', 'slack', 'slack', 'https://hooks.test/s', 1),
                ('c2', 'o1', 'mail', 'email', 'ops@example.com', 2),
                ('c3', 'o1', 'hook', 'webhook', 'https://w.test/h', 3)`;
            await sql`INSERT INTO maintenance (id, org_id, title, starts_at, ends_at, monitor_ids) VALUES ('w1', 'o1', 'old', 10, 20, '["m"]')`;
            for (const folder of held) renameSync(join(later, folder), join(dir, folder));
            rmSync(later, { recursive: true, force: true });
            await apply();
            const rows =
                await sql`SELECT id, kind, config, send_on_recovery FROM channels ORDER BY id`;
            expect(rows.map((r) => [r.id, r.config, r.send_on_recovery])).toEqual([
                ["c1", { url: "https://hooks.test/s" }, true],
                ["c2", { email: "ops@example.com" }, true],
                ["c3", { url: "https://w.test/h" }, true],
            ]);
            for (const r of rows) expect(normalizeConfig(r.kind, r.config).problem).toBeNull();
            const [w] = await sql`SELECT kind, active, starts_at, ends_at FROM maintenance`;
            expect(w).toMatchObject({ kind: "once", active: true });
            expect([Number(w!.starts_at), Number(w!.ends_at)]).toEqual([10, 20]);
        } finally {
            rmSync(dir, { recursive: true, force: true });
            await sql.end();
        }
    });
});

describe("the pace of alerts", () => {
    it("begins at most 20 in half a second, and holds back no single one", async () => {
        const begun = await Effect.runPromise(
            Effect.gen(function* () {
                const { turn } = makePace();
                let count = 0;
                const begin = Effect.andThen(
                    turn,
                    Effect.sync(() => count++),
                );
                yield* begin;
                yield* TestClock.adjust(400);
                yield* Effect.forEach(Array.from({ length: 119 }), () => Effect.forkChild(begin));
                const seen: number[] = [];
                for (const wait of [0, 100, 399, 1, 500, 10_000]) {
                    yield* TestClock.adjust(wait);
                    seen.push(count);
                }
                yield* begin;
                return [...seen, count];
            }).pipe(Effect.provide(TestClock.layer())),
        );
        expect(begun).toEqual([20, 21, 21, 40, 60, 120, 121]);
    });
});

describeDatabase("the pace of alerts in a running app", () => {
    /** An alert that was handled, as `count` new ones that wait. */
    const again = async (db: any, count: number) => {
        const [{ seq: _, ...row }] = (await db.select().from(outbox)).filter(
            (r: any) => r.listener === "notify",
        );
        const waiting = { ...row, status: "pending", attempts: 0, deliveredAt: null };
        const copies = Array.from({ length: count }, () => ({
            ...waiting,
            id: crypto.randomUUID(),
        }));
        await db.insert(outbox).values(copies);
    };

    it("does not let monitors without a channel hold up an alert", async () => {
        const x = await open();
        const a = await x.signUp();
        const config = { url: "https://hook.test/a" };
        const { id } = await a.call("/api/uptime/channel", { name: "h", kind: "webhook", config });
        const quiet = await x.addMonitor(a, { retries: 0 });
        x.world.down.add("https://site.test/");
        await a.call("/api/uptime/check", { id: quiet.id });
        await x.settle();
        // At 40 a second these would take 10 seconds.
        await again(x.db, 400);
        const loud = await x.addMonitor(a, { retries: 0, channelIds: [id] });
        await a.call("/api/uptime/check", { id: loud.id });
        const from = performance.now();
        await x.settle();
        expect(x.notifier.sent.map((s) => s.notice.monitor?.id)).toEqual([loud.id]);
        expect(performance.now() - from).toBeLessThan(5000);
    });

    it("leaves alerts that wait for their turn in the outbox at a stop, with all of their tries", async () => {
        let begun = 0;
        const x = await open({
            dispatch: { intervalMs: 20 },
            notifier: Layer.succeed(Notifier, {
                send: () =>
                    Effect.andThen(
                        Effect.sync(() => void begun++),
                        Effect.sleep(begun === 0 ? 0 : 1000),
                    ),
            }),
        });
        const a = await x.signUp();
        const config = { url: "https://hook.test/a" };
        const { id } = await a.call("/api/uptime/channel", { name: "h", kind: "webhook", config });
        const m = await x.addMonitor(a, { retries: 0, channelIds: [id] });
        x.world.down.add("https://site.test/");
        await a.call("/api/uptime/check", { id: m.id });
        const until = async (ready: () => boolean | Promise<boolean>) => {
            for (let i = 0; i < 500 && !(await ready()); i++) await Bun.sleep(10);
        };
        const byState = async (db: any) => {
            const alerts = (await db.select().from(outbox)).filter(
                (r: any) => r.listener === "notify",
            );
            return alerts.map((r: any) => `${r.status} ${r.attempts}`).sort();
        };
        await until(async () => (await byState(x.db))[0] === "delivered 1");
        await Bun.sleep(500);
        await again(x.db, 25);
        await until(async () => begun === 21 && !(await byState(x.db)).includes("pending 0"));
        await x.app.stop();
        expect(begun).toBe(21);
        const next = await open({ databaseUrl: TEST_DATABASE_URL });
        expect(await byState(next.db)).toEqual([
            ...Array.from({ length: 21 }, () => "delivered 1"),
            ...Array.from({ length: 5 }, () => "pending 0"),
        ]);
        await next.settle();
        expect(next.notifier.sent).toHaveLength(5);
    });
});
