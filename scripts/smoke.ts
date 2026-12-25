/**
 * Uses a release build as people do, because the tests run the source: a feature that is missing only in the
 * executable shows here. With a second build, the last release, it also goes back to that one at the end.
 *
 *     bun scripts/smoke.ts wakebird:smoke [ghcr.io/get-brickkit/wakebird:latest]
 *
 * Without Docker, on a database that it makes and deletes (needs openssl and the Postgres client):
 *
 *     bun run build && node_modules/.bin/brick build --outdir .tmp-build
 *     SMOKE_DATABASE_URL=postgresql://…/wakebird_smoke bun scripts/smoke.ts .tmp-build/server
 */
import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { CLIENT_ID, CLIENT_SECRET, oidcProvider } from "../test/oidc-provider";
import {
    browser,
    connectAgent,
    json,
    monitorsByMcp,
    signInWithPasskey,
    signInWithProvider,
} from "./smoke/browser";
import { compiled, docker, until, type App } from "./smoke/places";
import { bucket, LOGIN, mailServer, website } from "./smoke/servers";

const [build = "wakebird:smoke", lastRelease] = process.argv.slice(2);
const databaseUrl = process.env.SMOKE_DATABASE_URL;
const place = await (databaseUrl ? compiled(databaseUrl) : docker());
const { origin, here } = place;
const login = { email: "smoke@example.com", password: "correct horse battery" };
const fixture = (name: string) => Bun.file(join(import.meta.dir, "../test/fixtures", name));

const site = website(place.certificate);
const mail = await mailServer(place.certificate);
const backups = bucket();
const provider = oidcProvider(0, here);
const env = {
    BASE_URL: origin,
    AUTH_SECRET: crypto.randomUUID(),
    UPTIME_ALLOW_PRIVATE_TARGETS: "1",
    BACKUP_S3_ENDPOINT: `http://${here}:${backups.port}`,
    BACKUP_S3_BUCKET: "smoke",
    BACKUP_S3_ACCESS_KEY_ID: "smoke",
    BACKUP_S3_SECRET_ACCESS_KEY: "smoke",
    BACKUP_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    OIDC_ISSUER: provider.url,
    OIDC_CLIENT_ID: CLIENT_ID,
    OIDC_CLIENT_SECRET: CLIENT_SECRET,
    SSO_ALLOWED_DOMAINS: "example.com",
};

let app: App | undefined;
let worker: App | undefined;
const owner = browser(origin);
const visitor = browser(origin);
const step = async <A>(what: string, run: () => Promise<A>): Promise<A> => {
    const from = Date.now();
    const result = await run().catch((error) => {
        console.error(`Failed: ${what}`);
        throw error;
    });
    console.log(`${((Date.now() - from) / 1000).toFixed(1).padStart(5)} s  ${what}`);
    return result;
};

/** Each monitor type, with what a check of it says. `null` is up. */
const watched = `http://${here}:${site.port}`;
const answer = { url: watched, jsonPath: "$.status", jsonOp: "regex" };
const MONITORS: [name: string, settings: object, error: RegExp | null][] = [
    ["website", { ...answer, jsonExpected: "^ok$" }, null],
    ["wrong answer", { ...answer, jsonExpected: "^no$" }, /expected regex/],
    ["port", { type: "tcp", host: here, port: site.port }, null],
    ["certificate", { type: "cert", url: `https://${here}:${site.securePort}` }, null],
    ["ping", { type: "ping", host: "127.0.0.1" }, null],
    ["name", { type: "dns", host: place.dnsName, dnsType: "A" }, null],
    ["socket", { type: "websocket", url: `ws://${here}:${site.port}/socket` }, null],
    ["provider", { type: "statuspage", url: watched }, /API/],
];

/** macOS in stealth mode drops the echo. */
const pingAnswers = () =>
    Bun.spawnSync(["ping", "-c", "1", "127.0.0.1"], { timeout: 2000 }).success;
const notChecked: Record<string, string | false> = {
    ping: databaseUrl !== undefined && !pingAnswers() && "127.0.0.1 does not answer one here",
    name: !place.dnsName && "only Docker brings a DNS server",
};

const monitors = async () => (await owner.get("/api/uptime/overview")).monitors as any[];
/** Checks every monitor, sends the heartbeat and the alert, and says who is up. */
async function states() {
    const firing = await fixture("alertmanager/firing.json").json();
    const broken = new Set<string>();
    for (const { id, name, type, pushToken } of await monitors()) {
        const { ok } = await (type === "push"
            ? visitor.send(`/api/push/${pushToken}`)
            : type === "alertmanager"
              ? visitor.send(`/api/alertmanager/${pushToken}`, json(firing))
              : owner.send("/api/uptime/check", json({ id })));
        if (!ok) broken.add(name);
    }
    return new Map(
        (await monitors()).map(({ name, state }): [string, string] => [
            name,
            broken.has(name) ? "not checked" : state,
        ]),
    );
}

const channels: Record<string, string> = {};
/** Which channels can send. */
async function sending() {
    const sent = new Map<string, string>();
    for (const [name, id] of Object.entries(channels)) {
        const response = await owner.send("/api/uptime/test-channel", json({ id }));
        const { ok, error, message } = await response.json();
        sent.set(name, ok ? "sends" : `cannot send: ${error ?? message}`);
    }
    return sent;
}

try {
    await step("start on an empty database", async () => {
        app = await place.start(build, env);
        assert.match(await visitor.get("/"), /<html/);
    });
    await step("make the first account", async () => {
        const link = /\/setup#([\w-]+)/.exec(await app!.log());
        assert.ok(link, "The log has no setup link");
        await owner.call("setup", { token: link[1], ...login });
        await owner.post("/api/auth/sign-in/email", login);
        assert.equal(await owner.email(), login.email);
    });
    await step("sign in with a passkey and with a provider", async () => {
        assert.equal(await (await signInWithPasskey(origin, owner)).email(), login.email);
        const local = `http://localhost:${provider.server.port}`;
        const ada = await signInWithProvider(origin, provider.url, local);
        assert.equal(await ada.email(), "ada@example.com");
    });

    await step("check a monitor of each type", async () => {
        for (const [name, settings, expected] of MONITORS) {
            if (notChecked[name]) {
                console.log(`NOT CHECKED: ${name}, because ${notChecked[name]}`);
                continue;
            }
            const { id } = await owner.call("monitor", { name, url: "", retries: 0, ...settings });
            const { ok, error } = await owner.call("check", { id });
            if (expected) assert.match(error ?? "up", expected, name);
            else assert.deepEqual({ ok, error }, { ok: true, error: null }, name);
        }
        for (const type of ["push", "alertmanager"])
            await owner.call("monitor", { name: type, url: "", retries: 0, type });
    });
    await step("check from another location", async () => {
        const { id, token } = await owner.call("add-location", { name: "Elsewhere" });
        worker = await place.startWorker(build, {
            WAKEBIRD_ROLE: "worker",
            WAKEBIRD_SERVER: place.server,
            WAKEBIRD_WORKER_TOKEN: token,
            UPTIME_ALLOW_PRIVATE_TARGETS: "1",
        });
        await until("the location to be online", async () =>
            (await owner.get("/api/uptime/locations")).items.some(
                (l: any) => l.id === id && l.status === "online",
            ),
        );
        const monitor = { name: "from elsewhere", url: watched, retries: 0, locationIds: [id] };
        const { id: monitorId } = await owner.call("monitor", monitor);
        assert.equal((await owner.call("check", { id: monitorId })).ok, true);
    });

    await step("import from each source", async () => {
        const kuma = new Database(":memory:");
        kuma.run(
            "CREATE TABLE monitor (id INTEGER, name TEXT, type TEXT, url TEXT, active INTEGER)",
        );
        kuma.run("INSERT INTO monitor VALUES (1, 'imported', 'http', ?, 1)", [
            `${watched}/?imported`,
        ]);
        for (const [source, file] of [
            ["uptime-kuma", fixture("kuma-1.23-backup.json")],
            ["gatus", fixture("gatus.yaml")],
            ["checkmate", fixture("checkmate-export.json")],
            ["uptime-kuma", new File([new Uint8Array(kuma.serialize())], "kuma.db")],
        ] as const) {
            const form = new FormData();
            form.set("source", source);
            form.set("file", file);
            const seen = await owner.form("/api/uptime/import-preview", form);
            assert.ok(seen.counts.monitors > 0, `${file.name} has no monitors`);
            if (file.name === "kuma.db") {
                const { created, errors, skipped } = await owner.call("import-apply", {
                    token: seen.token,
                });
                assert.deepEqual([created.monitors, errors, skipped], [1, [], []]);
            }
        }
    });

    await step("send mail and notices", async () => {
        const { user, password } = LOGIN;
        const from = "Wakebird <status@example.com>";
        const smtp = { host: here, port: mail.port, secure: false, user, password, from };
        await owner.call("save-smtp-settings", smtp, "PUT");
        assert.deepEqual(await owner.call("smtp-test", {}), { ok: true, error: null });
        assert.match(mail.mails[0]!, /Subject: Wakebird test email/);
        // A fifth is the last one: the app sends five tests a minute.
        for (const [kind, config] of Object.entries({
            webhook: { url: `${watched}/webhook` },
            email: { email: "ops@example.com" },
            ntfy: { server: watched, topic: "ntfy" },
            apprise: { server: watched, key: "apprise" },
            matrix: { homeserver: watched, roomId: "!smoke:example.com", accessToken: "smoke" },
        }))
            channels[kind] = (await owner.call("channel", { name: kind, kind, config })).id;
        for (const [name, result] of await sending()) assert.equal(result, "sends", name);
        const [webhook, ntfy, apprise, matrix] = site.received;
        assert.deepEqual([webhook?.sent, webhook?.body.event], ["POST /webhook", "test"]);
        assert.deepEqual([ntfy?.sent, ntfy?.body.topic], ["POST /", "ntfy"]);
        assert.equal(apprise?.sent, "POST /notify/apprise");
        assert.match(matrix?.sent ?? "", /^PUT .*\/rooms\/!smoke:example.com\/send\//);
        assert.ok(mail.mails.some((m) => m.includes("To: ops@example.com")));
    });

    await step("publish a status page", async () => {
        const page = await owner.call("status-page", {
            slug: "smoke",
            title: "Smoke status",
            emailUpdates: "all",
            groups: [{ name: "All", monitorIds: (await monitors()).map((m) => m.id) }],
        });
        await visitor.get("/status/smoke");
        assert.match(await visitor.get("/status/smoke/rss"), /<rss/);
        const address = "/api/uptime/public-status?slug=smoke";
        const shown = (await visitor.get(address)).groups[0].monitors;
        assert.equal(shown.find((m: any) => m.name === "website").state, "up");
        const { token: badge } = await owner.call("set-monitor-badges", {
            id: (await monitors()).find((m) => m.name === "website").id,
            enabled: true,
        });
        assert.match(await visitor.get(`/badge/${badge}/status.svg`), /<title>website: up</);

        await owner.call("set-page-password", { id: page.id, password: "a page password" });
        assert.equal((await visitor.get(address)).locked, true);
        const password = { slug: "smoke", password: "a page password" };
        const { token } = await visitor.call("unlock-page", password);
        const open = await visitor.get(`${address}&token=${encodeURIComponent(token)}`);
        assert.equal(open.groups.length, 1);
        await owner.call("set-page-password", { id: page.id, password: "" });
    });

    await step("let agents in", async () => {
        const { length } = await monitors();
        const { key } = await owner.call("create-api-key", { name: "smoke", access: "read" });
        assert.equal((await monitorsByMcp(origin, { "x-api-key": key })).length, length);
        const authorization = `Bearer ${await connectAgent(origin, owner)}`;
        assert.equal((await monitorsByMcp(origin, { authorization })).length, length);
    });

    await step("save a backup", async () => {
        await place.sql("update brick_schedules set next_at = now() where name like '%backup%'");
        await until("the backup", () => backups.files.size > 0);
        const [backup] = backups.files.values();
        assert.equal(backup!.toString("latin1", 0, 6), "UKBK1\n");
        assert.ok(backup!.length > 20_000, `The backup has only ${backup!.length} bytes`);
    });

    const before = await step("check everything once more", async () => {
        const seen = await states();
        const down = ["wrong answer", "provider", "alertmanager"];
        for (const [name, state] of seen)
            assert.equal(state, down.includes(name) ? "down" : "up", name);
        return seen;
    });
    await step("stop while a mail server says nothing, and lose no mail", async () => {
        mail.silent = true;
        const asked = mail.asked;
        await visitor.call("subscribe", { slug: "smoke", email: "reader@example.com" });
        await until("the mail to be on its way", () => mail.asked > asked);
        assert.equal(await app!.stop(), 0, "The exit code. 137: Docker would have killed it.");
        mail.silent = false;
        await place.sql("update brick_outbox set available_at = now()");
        app = await place.start(build, env);
        await until("the mail", () => mail.mails.some((m) => m.includes("To: reader@example.com")));
        const waiting = "select count(*) from brick_outbox where status in ('pending', 'claimed')";
        await until(
            "a second copy, if there is one",
            async () => (await place.sql(waiting)).trim() === "0",
        );
    });

    if (lastRelease)
        await step(`go back to ${lastRelease}`, async () => {
            await app!.stop();
            app = await place.start(lastRelease, env);
            assert.equal(await owner.email(), login.email);
            const after = await states();
            assert.equal(after.get("website"), "up");
            const changed = [...before]
                .filter(([name, state]) => after.get(name) !== state)
                .map(([name, state]) => `"${name}" was ${state} and is ${after.get(name)}`);
            for (const [name, result] of await sending())
                if (result !== "sends") changed.push(`"${name}" ${result}`);
            for (const what of changed)
                console.log(
                    `::warning title=Going back to the last release::${what}. Say in CHANGELOG.md what to do first.`,
                );
        });
    const mails = mail.mails.filter((m) => m.includes("To: reader@example.com"));
    assert.equal(mails.length, 1, "The subscriber got the mail more than once");
    console.log("The build works.");
} catch (error) {
    console.error(await app?.log(), await worker?.log());
    throw error;
} finally {
    await place.cleanUp();
}
process.exit(0);
