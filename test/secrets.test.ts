import { describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import postgres from "postgres";
import { samePlace } from "../web/shared/address";
import { CHANNEL_KINDS, CHANNEL_SPECS } from "../web/shared/channel-kinds";
import { smtpPayload, touchesHost } from "../web/forms";
import { bootstrapAdmin } from "../src/bootstrap";
import { normalizeConfig } from "../src/channels";
import { createMailer, decryptSecret } from "../src/mail";
import { Mailer, notifierLayer } from "../src/notify";
import { channels, instanceSettings, monitors } from "../src/schema";
import { hasDatabase, TEST_DATABASE_URL } from "./db";
import { crudOf, expectStatus, fakeNet, open, type Account } from "./helpers";

const OLD = "https://old.example.test";
const EVIL = "https://evil.example.test";
const MOVED = {
    scheme: "http://old.example.test",
    port: "https://old.example.test:8443",
    host: EVIL,
};
const SECRET = "OLD-SECRET";

const KINDS = [
    {
        kind: "ntfy",
        field: "server",
        address: OLD,
        rest: { topic: "alerts" },
        secret: { token: SECRET },
        optional: true,
    },
    {
        kind: "gotify",
        field: "server",
        address: OLD,
        rest: {},
        secret: { appToken: SECRET },
        optional: false,
    },
    {
        kind: "matrix",
        field: "homeserver",
        address: OLD,
        rest: { roomId: "!r:example.test" },
        secret: { accessToken: SECRET },
        optional: false,
    },
    {
        kind: "webhook",
        field: "url",
        address: `${OLD}/hook`,
        rest: {},
        secret: { headers: `Authorization: Bearer ${SECRET}` },
        optional: true,
    },
    {
        kind: "apprise",
        field: "server",
        address: OLD,
        rest: {},
        secret: { key: SECRET },
        optional: false,
    },
    {
        kind: "apprise",
        field: "server",
        address: OLD,
        rest: {},
        secret: { urls: `json://sink.test/${SECRET}` },
        optional: false,
    },
] as const;

describe("the rule", () => {
    it("a server is its scheme, host and port; a secret address is all of it", () => {
        const at = "https://a.test/one";
        for (const next of ["https://A.TEST:443/two", "https://a.test"])
            expect(samePlace(at, next)).toBe(true);
        for (const next of [
            "http://a.test/one",
            "https://a.test:8443/one",
            "https://a.test.evil.test/one",
            "https://a.test@evil.test/one",
            "not an address",
        ])
            expect(samePlace(at, next)).toBe(false);
        expect(samePlace(at, "https://a.test/two", true)).toBe(false);
        expect(samePlace(at, "https://a.test/one?x=1", true)).toBe(false);
        expect(samePlace(at, "https://A.test/one", true)).toBe(true);
    });

    it("every kind with an address and a secret asks for the secret again when the address moves", () => {
        for (const kind of CHANNEL_KINDS) {
            const { fields } = CHANNEL_SPECS[kind];
            const addresses = fields.filter((f) => f.input === "url");
            const secrets = fields.filter((f) => f.secret && f.input !== "url");
            if (addresses.length === 0 || secrets.length === 0) continue;
            const keep = Object.fromEntries([
                ...fields.map((f) => [f.name, f.fallback ?? `saved-${f.name}`]),
                ...addresses.map((f) => [f.name, "https://old.test/a"]),
            ]);
            const input = Object.fromEntries(addresses.map((f) => [f.name, "https://new.test/a"]));
            expect([kind, normalizeConfig(kind, input, keep).problem]).toEqual([
                kind,
                expect.stringContaining("again"),
            ]);
        }
    });

    it("the monitor form notices a Host line added, removed or filled in", () => {
        const saved = ["Authorization", "Host"];
        expect(touchesHost(saved, "Authorization: \nHost: ")).toBe(false);
        expect(touchesHost(saved, "Authorization: \nhost: \n")).toBe(false);
        for (const text of [
            "Authorization: ",
            "Authorization: \nHost: other.test",
            "Authorization: \nHost: \nHOST: ",
        ])
            expect(touchesHost(saved, text)).toBe(true);
        expect(touchesHost(["Authorization"], "Authorization: \nHost: other.test")).toBe(true);
    });

    it("the mail form drops the password for a new server with no login, and only then", () => {
        const saved = { host: "a.test", port: 465, secure: true, user: "u", from: "a@b.test" };
        const sent = (fields: Record<string, string>) =>
            (smtpPayload(fields, saved) as { value: Record<string, unknown> }).value;
        expect(sent({ "smtp.host": "b.test", "smtp.user": "" }).password).toBe("");
        expect("password" in sent({ "smtp.host": "b.test" })).toBe(false);
        expect("password" in sent({ "smtp.user": "" })).toBe(false);
        expect("password" in sent({ "smtp.host": "A.test" })).toBe(false);
    });
});

interface Request {
    url: string;
    headers: Record<string, string>;
    body: string;
}

async function channelApp() {
    const seen: Request[] = [];
    const x = await open({
        notifier: notifierLayer(
            fakeNet({}, () => true),
            async (_net, url, o) => {
                seen.push({ url, headers: o.headers!, body: o.body! });
                // Apprise is read for more than the status.
                return { status: 200, body: "{}" };
            },
        ).pipe(Layer.provide(Layer.succeed(Mailer, { send: () => Effect.void }))),
    });
    const a = await x.signUp();
    const channel = crudOf(a, "channel");
    const make = async (kind: string, config: Record<string, string>) =>
        (await a.call("/api/uptime/channel", { name: "c", kind, config })).id as string;
    const saved = async (id: string) =>
        (await x.rows(channels)).find((c: any) => c.id === id)!.config as Record<string, string>;
    /** What goes out for a test and for a real down alert. */
    const sends = async (id: string) => {
        seen.length = 0;
        expect(await a.call("/api/uptime/test-channel", { id })).toEqual({ ok: true, error: null });
        const tested = seen.splice(0);
        const m = await x.addMonitor(a, {
            url: `https://site-${crypto.randomUUID()}.test/`,
            retries: 0,
            channelIds: [id],
        });
        const [row] = (await x.rows(monitors)).filter((r: any) => r.id === m.id);
        x.world.down.add(row.url);
        await a.call("/api/uptime/check", { id: m.id });
        await x.settle();
        const alerted = seen.splice(0);
        expect([tested.length > 0, alerted.length > 0]).toEqual([true, true]);
        return [...tested, ...alerted];
    };
    return { x, a, channel, make, saved, sends };
}

const refusal = async (response: Response) => {
    await expectStatus(response, 400);
    const { message } = (await response.json()) as { message: string };
    return message;
};

describe.skipIf(!hasDatabase)("a channel's saved secret stays with its address", () => {
    for (const c of KINDS)
        it(`${c.kind}: a new scheme, port or host needs the secret again, and nothing reaches it`, async () => {
            const { channel, make, saved, sends } = await channelApp();
            const original = { [c.field]: c.address, ...c.rest, ...c.secret };
            const id = await make(c.kind, original);
            const before = await saved(id);
            for (const moved of Object.values(MOVED)) {
                const address = c.address.replace(OLD, moved);
                expect(
                    await refusal(await channel.update(id, { config: { [c.field]: address } })),
                ).toContain("again");
                if (!c.optional) {
                    const blank = Object.fromEntries(Object.keys(c.secret).map((k) => [k, ""]));
                    await expectStatus(
                        await channel.update(id, { config: { [c.field]: address, ...blank } }),
                        400,
                    );
                }
            }
            expect(await saved(id)).toEqual(before);
            for (const request of await sends(id)) {
                expect(new URL(request.url).origin).toBe(OLD);
                expect(JSON.stringify(request)).toContain(SECRET);
            }
        });

    for (const c of KINDS)
        it(`${c.kind}: the name, or an edit that leaves the address alone, keeps the secret`, async () => {
            const { channel, make, saved, sends } = await channelApp();
            const id = await make(c.kind, { [c.field]: c.address, ...c.rest, ...c.secret });
            const before = await saved(id);
            await expectStatus(await channel.update(id, { name: "renamed" }), 200);
            await expectStatus(await channel.update(id, { config: {} }), 200);
            await expectStatus(
                await channel.update(id, { config: { [c.field]: `${c.address}/` } }),
                200,
            );
            expect(await saved(id)).toEqual(before);
            for (const request of await sends(id))
                expect(JSON.stringify(request)).toContain(SECRET);
        });

    for (const c of KINDS)
        it(`${c.kind}: a new address with a new secret gets only the new one`, async () => {
            const { channel, make, sends } = await channelApp();
            const id = await make(c.kind, { [c.field]: c.address, ...c.rest, ...c.secret });
            const fresh = Object.fromEntries(
                Object.entries(c.secret).map(([k, v]) => [k, v.replace(SECRET, "NEW-SECRET")]),
            );
            await expectStatus(
                await channel.update(id, { config: { [c.field]: EVIL, ...fresh } }),
                200,
            );
            for (const request of await sends(id)) {
                expect(new URL(request.url).origin).toBe(EVIL);
                expect(JSON.stringify(request)).toContain("NEW-SECRET");
                expect(JSON.stringify(request)).not.toContain(SECRET);
            }
        });

    for (const c of KINDS.filter((k) => k.optional))
        it(`${c.kind}: an optional secret sent empty with a new address is dropped`, async () => {
            const { channel, make, sends } = await channelApp();
            const id = await make(c.kind, { [c.field]: c.address, ...c.rest, ...c.secret });
            const blank = Object.fromEntries(Object.keys(c.secret).map((k) => [k, ""]));
            await expectStatus(
                await channel.update(id, { config: { [c.field]: EVIL, ...blank } }),
                200,
            );
            for (const request of await sends(id))
                expect(JSON.stringify(request)).not.toContain(SECRET);
        });

    it("ntfy, gotify, matrix and apprise keep the secret for another path on the same server", async () => {
        const { channel, make, saved } = await channelApp();
        for (const c of KINDS.filter((k) => k.kind !== "webhook")) {
            const id = await make(c.kind, { [c.field]: c.address, ...c.rest, ...c.secret });
            await expectStatus(
                await channel.update(id, { config: { [c.field]: `${OLD}/sub` } }),
                200,
            );
            expect(await saved(id)).toMatchObject({ [c.field]: `${OLD}/sub`, ...c.secret });
        }
    });

    it("a webhook's path and query are part of its address", async () => {
        const { channel, make, saved, sends } = await channelApp();
        const id = await make("webhook", {
            url: `${OLD}/hooks/mine`,
            headers: `Authorization: Bearer ${SECRET}`,
        });
        for (const url of [`${OLD}/hooks/theirs`, `${OLD}/hooks/mine?to=them`, OLD])
            await expectStatus(await channel.update(id, { config: { url } }), 400);
        expect((await saved(id)).url).toBe(`${OLD}/hooks/mine`);
        for (const request of await sends(id)) expect(request.url).toBe(`${OLD}/hooks/mine`);
    });

    it("a webhook's signing secret does not sign for a new address", async () => {
        const { a, channel, make, saved, sends } = await channelApp();
        const id = await make("webhook", { url: `${OLD}/hook` });
        const { secret } = await a.call("/api/uptime/rotate-channel-secret", { id });
        for (const url of [`${EVIL}/hook`, `${OLD}/other`])
            expect(await refusal(await channel.update(id, { config: { url } }))).toContain(
                '"secret": ""',
            );
        await expectStatus(
            await channel.update(id, { config: { url: `${EVIL}/hook`, secret: "whsec_mine" } }),
            400,
        );
        expect((await saved(id)).secret).toBe(secret);
        for (const request of await sends(id)) {
            expect(request.url).toBe(`${OLD}/hook`);
            expect(request.headers["webhook-signature"]).toBeDefined();
        }
        await expectStatus(
            await channel.update(id, { config: { url: `${EVIL}/hook`, secret: "" } }),
            200,
        );
        expect((await saved(id)).secret).toBeUndefined();
        for (const request of await sends(id))
            expect(request.headers["webhook-signature"]).toBeUndefined();
    });
});

/** Runs the requests while the row is locked, so each has read what it read before any of them writes. */
async function atOnce(table: string, id: string, requests: (() => Promise<Response>)[]) {
    const holder = postgres(TEST_DATABASE_URL!, { max: 1 });
    const watcher = postgres(TEST_DATABASE_URL!, { max: 1 });
    const pending: Promise<Response>[] = [];
    try {
        await holder.begin(async (tx) => {
            await tx`SELECT 1 FROM ${tx(table)} WHERE id = ${id} FOR UPDATE`;
            for (const request of requests) {
                pending.push(request());
                const until = Date.now() + 3000;
                for (;;) {
                    const [{ waiting }] = (await watcher`
                        SELECT count(*)::int AS waiting FROM pg_stat_activity
                        WHERE datname = current_database() AND wait_event_type = 'Lock'
                    `) as unknown as [{ waiting: number }];
                    if (waiting >= pending.length) break;
                    if (Date.now() > until) throw new Error("the request never reached the row");
                    await new Promise((resolve) => setTimeout(resolve, 10));
                }
            }
        });
        return await Promise.all(pending);
    } finally {
        await holder.end();
        await watcher.end();
    }
}

async function monitorApp(
    headers = [{ name: "Authorization", value: SECRET }],
    options: Parameters<typeof open>[0] = {},
) {
    const x = await open(options);
    const a = await x.signUp();
    const monitor = crudOf(a, "monitor");
    const { id } = await x.addMonitor(a, { url: `${OLD}/health`, headers });
    const saved = async () => (await x.rows(monitors)).find((m: any) => m.id === id)!;
    const sent = async () => {
        await a.call("/api/uptime/check", { id });
        return x.world.lastHttp as { url: string; headers: Record<string, string> };
    };
    return { x, a, monitor, id, saved, sent };
}

const blankHeader = [{ name: "Authorization", value: "" }];

describe.skipIf(!hasDatabase)("a monitor's saved header values stay with its server", () => {
    it("a new scheme, port or host needs the values again", async () => {
        const { monitor, id, saved, sent } = await monitorApp();
        for (const moved of Object.values(MOVED))
            for (const data of [{}, { headers: blankHeader }])
                expect(
                    await refusal(await monitor.update(id, { url: `${moved}/health`, ...data })),
                ).toContain("header values again");
        expect((await saved()).url).toBe(`${OLD}/health`);
        expect(await sent()).toMatchObject({
            url: `${OLD}/health`,
            headers: { Authorization: SECRET },
        });
    });

    it("another path or name keeps them, and new or removed headers go with a new address", async () => {
        const { monitor, id, saved, sent } = await monitorApp();
        await expectStatus(await monitor.update(id, { name: "renamed" }), 200);
        await expectStatus(await monitor.update(id, { url: `${OLD}/ready?full=1` }), 200);
        await expectStatus(
            await monitor.update(id, { url: `${OLD}/health`, headers: blankHeader }),
            200,
        );
        expect((await saved()).headers).toEqual([{ name: "Authorization", value: SECRET }]);

        await expectStatus(
            await monitor.update(id, {
                url: EVIL,
                headers: [{ name: "Authorization", value: "NEW-SECRET" }],
            }),
            200,
        );
        expect((await sent()).headers).toEqual({ Authorization: "NEW-SECRET" });
        await expectStatus(await monitor.update(id, { url: OLD, headers: [] }), 200);
        expect((await sent()).headers).toEqual({});
    });

    it("headers that are never sent, or have no value, do not hold the address", async () => {
        const { x, a, monitor, id } = await monitorApp([{ name: "X-Empty", value: "" }]);
        await expectStatus(await monitor.update(id, { url: EVIL }), 200);
        const cert = await x.addMonitor(a, {
            type: "cert",
            url: `${OLD}/`,
            headers: [{ name: "Authorization", value: SECRET }],
        });
        await expectStatus(await monitor.update(cert.id, { url: `${EVIL}/` }), 200);
    });

    it("an agent gets the same answer", async () => {
        const { x, a, id, saved } = await monitorApp();
        const { key } = await a.call("/api/uptime/create-api-key", {
            name: "agent",
            access: "write",
        });
        const answer = await x.send(
            "/mcp",
            "POST",
            {
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name: "update_monitor", arguments: { id, url: EVIL } },
            },
            { accept: "application/json, text/event-stream", "x-api-key": key },
        );
        const { result } = (await answer.json()) as any;
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("header values again");
        expect((await saved()).url).toBe(`${OLD}/health`);
    });
});

const TOKEN = { name: "Authorization", value: SECRET };
const TENANT = "tenant.example.test";
const OTHER = "other.example.test";
const blank = (name: string) => ({ name, value: "" });
const given = (name: string, value: string) => ({ name, value });

describe.skipIf(!hasDatabase)("a Host header says which site gets a monitor's values", () => {
    const refused = async (
        saved: { name: string; value: string }[],
        edits: { name: string; value: string }[][],
    ) => {
        const app = await monitorApp(saved);
        for (const headers of edits)
            expect([headers, await refusal(await app.monitor.update(app.id, { headers }))]).toEqual(
                [headers, expect.stringContaining("header values again: the Host header changed")],
            );
        expect((await app.saved()).headers).toEqual(saved);
    };

    it("adding one needs the other values again, in any letter case or spacing", async () => {
        await refused(
            [TOKEN],
            [
                [blank("Authorization"), given("Host", OTHER)],
                [blank("Authorization"), given("hOsT", OTHER)],
                [blank("Authorization"), given("HOST", `  ${OTHER}  `)],
                [given("host", OTHER), blank("authorization")],
                [blank("Authorization"), blank("Host")],
            ],
        );
    });

    it("so does changing, removing or repeating the saved one", async () => {
        await refused(
            [TOKEN, given("Host", TENANT)],
            [
                [blank("Authorization"), given("Host", OTHER)],
                [blank("Authorization"), given("host", ` ${OTHER} `)],
                [blank("Authorization")],
                [blank("Authorization"), blank("Host"), given("host", OTHER)],
                [blank("Authorization"), given("HOST", OTHER), blank("Host")],
                [blank("Authorization"), blank("Host"), blank("Host")],
            ],
        );
    });

    it("an unchanged one keeps everything", async () => {
        for (const saved of [
            [TOKEN, given("Host", TENANT)],
            [TOKEN, given("Host", TENANT), given("host", OTHER)],
        ]) {
            const { monitor, id, saved: row } = await monitorApp(saved);
            const blanks = saved.map((h) => blank(h.name));
            await expectStatus(await monitor.update(id, { headers: blanks }), 200);
            await expectStatus(await monitor.update(id, { name: "renamed" }), 200);
            await expectStatus(await monitor.update(id, { url: `${OLD}/ready` }), 200);
            expect((await row()).headers).toEqual(saved);
        }
        const { monitor, id, sent } = await monitorApp([TOKEN, given("Host", TENANT)]);
        for (const same of [TENANT.toUpperCase(), ` ${TENANT} `])
            await expectStatus(
                await monitor.update(id, {
                    headers: [blank("Authorization"), given("Host", same)],
                }),
                200,
            );
        expect((await sent()).headers.Authorization).toBe(SECRET);
    });

    it("values sent again, or removed, go with the new one", async () => {
        const { monitor, id, sent } = await monitorApp([TOKEN, given("Host", TENANT)]);
        await expectStatus(
            await monitor.update(id, {
                headers: [given("Authorization", "NEW-SECRET"), given("Host", OTHER)],
            }),
            200,
        );
        expect((await sent()).headers).toEqual({ Authorization: "NEW-SECRET", Host: OTHER });
        await expectStatus(await monitor.update(id, { headers: [given("Host", TENANT)] }), 200);
        expect((await sent()).headers).toEqual({ Host: TENANT });
    });

    it("a query saved in the address is not sent to another site either", async () => {
        const address = `${OLD}/health?key=${SECRET}`;
        const { monitor, id, saved, sent } = await monitorApp([]);
        await expectStatus(await monitor.update(id, { url: address }), 200);
        const move = { headers: [given("Host", OTHER)] };
        expect(await refusal(await monitor.update(id, move))).toContain(
            "Enter the address again: the Host header changed",
        );
        expect((await saved()).headers).toEqual([]);
        await expectStatus(await monitor.update(id, { name: "renamed", headers: [] }), 200);
        expect(await sent()).toMatchObject({ url: address, headers: {} });

        const host = [given("Host", TENANT)];
        await expectStatus(await monitor.update(id, { url: address, headers: host }), 200);
        for (const headers of [[], [given("Host", OTHER)]])
            expect(await refusal(await monitor.update(id, { headers }))).toContain(
                "Enter the address again",
            );
        await expectStatus(await monitor.update(id, { headers: [blank("Host")] }), 200);

        await expectStatus(await monitor.update(id, { url: `${OLD}/health`, ...move }), 200);
        expect((await sent()).url).toBe(`${OLD}/health`);
    });

    it("says both when a header value and the address query are saved", async () => {
        const { monitor, id } = await monitorApp();
        await expectStatus(await monitor.update(id, { url: `${OLD}/health?key=${SECRET}` }), 200);
        expect(
            await refusal(
                await monitor.update(id, {
                    headers: [blank("Authorization"), given("Host", OTHER)],
                }),
            ),
        ).toContain("Enter the header values and the address again: the Host header changed");
    });

    it("a name with a space around it is not a header name", async () => {
        const { monitor, id } = await monitorApp();
        for (const name of [" Host", "Host ", "Host:"])
            await expectStatus(
                await monitor.update(id, { headers: [blank("Authorization"), given(name, OTHER)] }),
                400,
            );
    });

    it("an agent is told why", async () => {
        const { x, a, id, saved } = await monitorApp();
        const { key } = await a.call("/api/uptime/create-api-key", {
            name: "agent",
            access: "write",
        });
        const answer = await x.send(
            "/mcp",
            "POST",
            {
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: {
                    name: "update_monitor",
                    arguments: { id, headers: [blank("Authorization"), given("Host", OTHER)] },
                },
            },
            { accept: "application/json, text/event-stream", "x-api-key": key },
        );
        const { result } = (await answer.json()) as any;
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("the Host header changed");
        expect((await saved()).headers).toEqual([TOKEN]);
    });
});

describe.skipIf(!hasDatabase)("the headers of a monitor", () => {
    it("a no-break space after a Host value is another host, a space or tab is not", async () => {
        const { monitor, id, saved } = await monitorApp([TOKEN, given("Host", TENANT)]);
        for (const same of [` ${TENANT}\t`, TENANT])
            await expectStatus(
                await monitor.update(id, {
                    headers: [blank("Authorization"), given("Host", same)],
                }),
                200,
            );
        for (const other of [`${TENANT}\u00a0`, `\u00a0${TENANT}`])
            expect(
                await refusal(
                    await monitor.update(id, {
                        headers: [blank("Authorization"), given("Host", other)],
                    }),
                ),
            ).toContain("the Host header changed");
        expect((await saved()).headers[1]).toEqual(given("Host", TENANT));
    });

    it("Content-Length and Transfer-Encoding are refused, on a new monitor and on a saved one", async () => {
        const { x, a, monitor, id, saved } = await monitorApp();
        for (const name of ["Content-Length", "transfer-encoding", "TRANSFER-ENCODING"]) {
            const headers = [given(name, "1")];
            const wanted = `Remove the ${name} header`;
            expect(await refusal(await monitor.update(id, { headers }))).toContain(wanted);
            const made = await a.raw("/api/uptime/monitor", {
                name: "m",
                type: "http",
                url: OLD,
                headers,
            });
            expect(await refusal(made)).toContain(wanted);
        }
        expect((await saved()).headers).toEqual([TOKEN]);
        expect(await x.rows(monitors)).toHaveLength(1);
    });

    it("a monitor that had one from before is checked without it, and can still be changed", async () => {
        const { x, monitor, id, sent } = await monitorApp();
        const headers = [
            TOKEN,
            given("content-length", "3"),
            given("Transfer-Encoding", "chunked"),
        ];
        await (x.db as any).update(monitors).set({ headers }).where(eq(monitors.id, id));
        expect((await sent()).headers).toEqual({ Authorization: SECRET });
        await expectStatus(await monitor.update(id, { name: "renamed" }), 200);
        await expectStatus(await monitor.update(id, { headers: [blank("Authorization")] }), 200);
        expect((await sent()).headers).toEqual({ Authorization: SECRET });
    });
});

describe.skipIf(!hasDatabase)("a login in a server address", () => {
    const servers = KINDS.filter((c) => c.field !== "url");
    const LOGIN = "https://me:PASSWORD@old.example.test";

    for (const c of servers)
        it(`${c.kind}: is refused when saved`, async () => {
            const { a, channel, make, saved } = await channelApp();
            const config = { ...c.rest, ...c.secret };
            for (const login of ["me:PASSWORD@", "me@", ":PASSWORD@"]) {
                const response = await a.raw("/api/uptime/channel", {
                    name: "c",
                    kind: c.kind,
                    config: { ...config, [c.field]: `https://${login}old.example.test` },
                });
                expect(await refusal(response)).toContain("without a login");
            }
            const id = await make(c.kind, { ...config, [c.field]: OLD });
            expect(
                await refusal(await channel.update(id, { config: { [c.field]: LOGIN } })),
            ).toContain("without a login");
            expect((await saved(id))[c.field]).toBe(OLD);
        });

    for (const c of servers)
        it(`${c.kind}: saved before, it keeps sending and is not shown`, async () => {
            const { x, a, channel, make, saved, sends } = await channelApp();
            const id = await make(c.kind, { ...c.rest, ...c.secret, [c.field]: OLD });
            const legacy = { ...(await saved(id)), [c.field]: LOGIN };
            await (x.db as any).update(channels).set({ config: legacy }).where(eq(channels.id, id));

            for (const request of await sends(id))
                expect(JSON.stringify(request)).toContain(SECRET);
            const shown = JSON.stringify([
                await (await channel.get(id)).json(),
                await a.call("/api/uptime/channel/query", {}),
            ]);
            expect(shown).not.toContain("PASSWORD");
            expect(shown).toContain(OLD);
            await expectStatus(await channel.update(id, { name: "renamed" }), 200);
            expect(await refusal(await channel.update(id, { config: {} }))).toContain(
                "without a login",
            );
            await expectStatus(await channel.update(id, { config: { [c.field]: OLD } }), 200);
            expect(await saved(id)).toEqual({ ...legacy, [c.field]: OLD });
        });
});

const ADMIN_PASSWORD = "correct horse battery";
const mailServer = {
    host: "smtp.example.test",
    port: 465,
    secure: true,
    user: "mailer",
    from: "alerts@example.test",
};

async function mailApp() {
    const x = await open({ edition: "self-hosted" });
    const db = x.db as any;
    await bootstrapAdmin(x.auth, db, {
        ADMIN_EMAIL: "admin@example.com",
        ADMIN_PASSWORD,
        ADMIN_ORG_NAME: "Acme",
    });
    const admin: Account = await x.signIn("admin@example.com", ADMIN_PASSWORD);
    const save = (change: Record<string, unknown> = {}) =>
        admin.raw("/api/uptime/save-smtp-settings", { ...mailServer, ...change }, "PUT");
    const saved = async () => (await x.rows(instanceSettings))[0]!;
    /** The server and password the mailer uses for the next alert or test. */
    const delivery = async () => {
        const used: { servername: string; port: number; password?: string }[] = [];
        const mailer = createMailer({
            db,
            secret: "x".repeat(40),
            net: fakeNet(
                { "smtp.example.test": ["93.184.216.34"], "evil.example.test": ["93.184.216.35"] },
                () => true,
            ),
            selfHosted: true,
            createTransport: ((o: any) => {
                used.push({
                    servername: o.tls.servername,
                    port: o.port,
                    password: o.auth?.pass,
                });
                return { sendMail: async () => {}, close() {} };
            }) as any,
        });
        await Effect.runPromise(
            Effect.gen(function* () {
                yield* (yield* Mailer).send({ to: "a@b.test", subject: "s", text: "t" });
            }).pipe(Effect.provide(mailer.layer)),
        );
        return used[0]!;
    };
    return { save, saved, delivery };
}

describe.skipIf(!hasDatabase)("the saved mail password stays with its server", () => {
    it("a new host, port or encryption needs it again", async () => {
        const { save, delivery } = await mailApp();
        await expectStatus(await save({ password: SECRET }), 200);
        for (const moved of [{ host: "evil.example.test" }, { port: 587 }, { secure: false }])
            expect(await refusal(await save(moved))).toContain("password again");
        expect(await delivery()).toEqual({
            servername: "smtp.example.test",
            port: 465,
            password: SECRET,
        });
    });

    it("the username, sender or letter case keeps it, and a new server takes a new one", async () => {
        const { save, saved, delivery } = await mailApp();
        await expectStatus(await save({ password: SECRET }), 200);
        await expectStatus(await save({ user: "other", from: "a@example.test" }), 200);
        await expectStatus(await save({ host: "SMTP.Example.Test" }), 200);
        expect(decryptSecret("x".repeat(40), (await saved()).smtpPasswordEnc)).toBe(SECRET);
        await expectStatus(await save({ host: "evil.example.test", password: "NEW-SECRET" }), 200);
        expect((await delivery()).password).toBe("NEW-SECRET");
        await expectStatus(await save({ password: "" }), 200);
        await expectStatus(await save({ port: 587 }), 200);
        expect((await delivery()).password).toBe("");
    });
});

describe.skipIf(!hasDatabase)("two updates at once", () => {
    it("a channel never ends up with the old secret at the new address", async () => {
        const { channel, make, saved } = await channelApp();
        const id = await make("gotify", { server: OLD, appToken: SECRET });
        const answers = await atOnce("channels", id, [
            () => channel.update(id, { config: { server: EVIL, appToken: "mine" } }),
            () => channel.update(id, { config: { priority: "8" } }),
        ]);
        expect(answers.map((r) => r.status)).toEqual([200, 200]);
        const config = await saved(id);
        expect([config.server, config.appToken]).not.toEqual([EVIL, SECRET]);
    });

    it("a monitor keeping its header values does not hand them to a new address", async () => {
        const { monitor, id, saved } = await monitorApp();
        const answers = await atOnce("monitors", id, [
            () =>
                monitor.update(id, { url: EVIL, headers: [{ name: "Authorization", value: "m" }] }),
            () => monitor.update(id, { headers: blankHeader }),
        ]);
        expect(answers.map((r) => r.status)).toEqual([200, 200]);
        const row = await saved();
        expect(row.url).toBe(EVIL);
        expect(JSON.stringify(row.headers)).not.toContain(SECRET);
    });

    it("an address change cannot slip past a header being saved", async () => {
        const { monitor, id, saved } = await monitorApp([]);
        const answers = await atOnce("monitors", id, [
            () => monitor.update(id, { headers: [{ name: "Authorization", value: SECRET }] }),
            () => monitor.update(id, { url: EVIL }),
        ]);
        expect(answers.map((r) => r.status)).toEqual([200, 400]);
        expect((await saved()).url).toBe(`${OLD}/health`);
    });

    it("a slow lookup of a new address does not lock the monitor against its checks", async () => {
        const lookup = Promise.withResolvers<void>();
        const asked = Promise.withResolvers<void>();
        const { monitor, id } = await monitorApp([], {
            net: {
                resolve: async (host) => {
                    if (host === "slow.example.test") {
                        asked.resolve();
                        await lookup.promise;
                    }
                    return ["93.184.216.34"];
                },
                allowed: () => true,
            },
        });
        const update = monitor.update(id, { url: "https://slow.example.test/" });
        await asked.promise;
        const sql = postgres(TEST_DATABASE_URL!, { max: 1 });
        try {
            await sql.begin((tx) => tx`SELECT 1 FROM monitors WHERE id = ${id} FOR UPDATE NOWAIT`);
        } finally {
            lookup.resolve();
            await sql.end();
        }
        await expectStatus(await update, 200);
    });

    it("a mail server change cannot slip past a password being saved", async () => {
        const { save, saved } = await mailApp();
        await expectStatus(await save(), 200);
        const answers = await atOnce("instance_settings", "instance", [
            () => save({ password: SECRET }),
            () => save({ host: "evil.example.test" }),
        ]);
        expect(answers.map((r) => r.status)).toEqual([200, 400]);
        expect((await saved()).smtpHost).toBe("smtp.example.test");
    });
});
