import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCheckmateExport } from "../src/import-checkmate";
import { parseGatusConfig } from "../src/import-gatus";
import { ImportError } from "../src/import-plan";
import { parseKumaBackup, parseKumaDb } from "../src/import-kuma";
import { channels, dailyStats, maintenance, monitors, statusPages } from "../src/schema";
import { describeDatabase } from "./db";
import { fakeNet, open as openApp, type Account } from "./helpers";

const fixture = (name: string) => readFileSync(join(import.meta.dir, "fixtures", name), "utf8");
const DAY = 86_400_000;
const NOW = Date.now();
const day = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString().slice(0, 10);

/** A small `kuma.db` with Uptime Kuma's real table and column names: 1.x keeps heartbeats, 2.x adds `stat_daily` and newer monitor columns. */
function kumaDb(version: 1 | 2): Uint8Array<ArrayBuffer> {
    const dir = mkdtempSync(join(tmpdir(), "kuma-fixture-"));
    const path = join(dir, "kuma.db");
    const db = new Database(path);
    const v2 =
        version === 2
            ? ", json_path TEXT, expected_value TEXT, invert_keyword INTEGER DEFAULT 0"
            : "";
    db.run(`CREATE TABLE monitor (id INTEGER PRIMARY KEY, name TEXT, active INTEGER DEFAULT 1, user_id INTEGER,
        interval INTEGER DEFAULT 60, url TEXT, type TEXT, weight INTEGER DEFAULT 2000, hostname TEXT, port INTEGER,
        created_date DATETIME, keyword TEXT, maxretries INTEGER DEFAULT 0, ignore_tls INTEGER DEFAULT 0,
        upside_down INTEGER DEFAULT 0, maxredirects INTEGER DEFAULT 10, accepted_statuscodes_json TEXT DEFAULT '["200-299"]',
        dns_resolve_type TEXT, dns_resolve_server TEXT, retry_interval INTEGER DEFAULT 60, push_token TEXT, method TEXT DEFAULT 'GET',
        body TEXT, headers TEXT, expiry_notification INTEGER DEFAULT 1, parent INTEGER, resend_interval INTEGER DEFAULT 0,
        timeout REAL DEFAULT 48, description TEXT${v2})`);
    db.run(
        "CREATE TABLE notification (id INTEGER PRIMARY KEY, name TEXT, config TEXT, active INTEGER, user_id INTEGER, is_default INTEGER)",
    );
    db.run(
        "CREATE TABLE monitor_notification (id INTEGER PRIMARY KEY, monitor_id INTEGER, notification_id INTEGER)",
    );
    db.run("CREATE TABLE tag (id INTEGER PRIMARY KEY, name TEXT, color TEXT)");
    db.run(
        "CREATE TABLE monitor_tag (id INTEGER PRIMARY KEY, monitor_id INTEGER, tag_id INTEGER, value TEXT)",
    );
    db.run(
        'CREATE TABLE "group" (id INTEGER PRIMARY KEY, name TEXT, created_date DATETIME, public INTEGER, active INTEGER, weight INTEGER, status_page_id INTEGER)',
    );
    db.run(
        "CREATE TABLE monitor_group (id INTEGER PRIMARY KEY, monitor_id INTEGER, group_id INTEGER, weight INTEGER, send_url INTEGER)",
    );
    db.run(
        "CREATE TABLE status_page (id INTEGER PRIMARY KEY, slug TEXT, title TEXT, description TEXT, icon TEXT, theme TEXT, published INTEGER, footer_text TEXT, custom_css TEXT, show_powered_by INTEGER)",
    );
    db.run(
        "CREATE TABLE status_page_cname (id INTEGER PRIMARY KEY, status_page_id INTEGER, domain TEXT)",
    );
    db.run(
        "CREATE TABLE maintenance (id INTEGER PRIMARY KEY, title TEXT, description TEXT, active INTEGER, strategy TEXT, interval_day INTEGER, start_date DATETIME, end_date DATETIME, start_time TIME, end_time TIME, weekdays TEXT, days_of_month TEXT, timezone TEXT)",
    );
    db.run(
        "CREATE TABLE monitor_maintenance (id INTEGER PRIMARY KEY, maintenance_id INTEGER, monitor_id INTEGER)",
    );
    db.run(
        "CREATE TABLE heartbeat (id INTEGER PRIMARY KEY, important INTEGER, monitor_id INTEGER, status INTEGER, msg TEXT, time DATETIME, ping INTEGER, duration INTEGER)",
    );
    if (version === 2)
        db.run(
            "CREATE TABLE stat_daily (id INTEGER PRIMARY KEY, monitor_id INTEGER, timestamp INTEGER, ping REAL, ping_min REAL, ping_max REAL, up INTEGER, down INTEGER, extras TEXT)",
        );

    db.run("INSERT INTO notification VALUES (1, 'Alerts', ?, 1, 1, 0)", [
        JSON.stringify({
            name: "Alerts",
            type: "slack",
            slackwebhookURL: "https://hooks.slack.com/services/A/B/C",
        }),
    ]);
    db.run(
        "INSERT INTO monitor (id, name, type, url, interval, active, parent) VALUES (1, 'Prod', 'group', NULL, 60, 1, NULL)",
    );
    db.run(
        "INSERT INTO monitor (id, name, type, url, interval, active, parent, maxretries, retry_interval, resend_interval) VALUES (2, 'Site', 'http', 'https://site.example.com/', 60, 1, 1, 1, 20, 5)",
    );
    db.run(
        "INSERT INTO monitor (id, name, type, hostname, port, interval, active) VALUES (3, 'DB', 'port', 'db.example.com', 5432, 60, 1)",
    );
    db.run(
        "INSERT INTO monitor (id, name, type, interval, active) VALUES (4, 'Docker thing', 'docker', 60, 1)",
    );
    db.run("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (2, 1)");
    db.run("INSERT INTO tag VALUES (1, 'env', '#059669')");
    db.run("INSERT INTO monitor_tag (monitor_id, tag_id, value) VALUES (2, 1, 'prod')");
    db.run(
        "INSERT INTO status_page VALUES (1, 'main', 'Acme status', 'All systems', '/icon.svg', 'dark', 1, 'Thanks', 'body{color:red}', 1)",
    );
    db.run("INSERT INTO status_page_cname (status_page_id, domain) VALUES (1, 'status.acme.dev')");
    db.run(
        "INSERT INTO \"group\" VALUES (1, 'Web', NULL, 1, 1, 1, 1), (2, 'Empty', NULL, 1, 1, 2, 1)",
    );
    db.run(
        "INSERT INTO monitor_group (monitor_id, group_id, weight) VALUES (2, 1, 1), (3, 1, 2), (4, 2, 1)",
    );
    db.run(
        "INSERT INTO maintenance VALUES (1, 'Weekly', '', 1, 'recurring-weekday', 1, '2026-01-01 00:00:00', NULL, '02:00', '04:00', '[7,1]', '[]', 'Europe/Berlin')",
    );
    db.run(
        "INSERT INTO maintenance VALUES (2, 'Once', '', 1, 'single', 1, '2026-07-01 10:00:00', '2026-07-01 12:00:00', NULL, NULL, '[]', '[]', 'UTC')",
    );
    db.run(
        "INSERT INTO maintenance VALUES (3, 'Cron', '', 1, 'cron', 1, NULL, NULL, NULL, NULL, '[]', '[]', 'UTC')",
    );
    db.run(
        "INSERT INTO monitor_maintenance (maintenance_id, monitor_id) VALUES (1, 2), (2, 2), (2, 3)",
    );

    db.run(
        "CREATE TABLE maintenance_status_page (id INTEGER PRIMARY KEY, maintenance_id INTEGER, status_page_id INTEGER)",
    );
    db.run(
        "INSERT INTO maintenance_status_page (maintenance_id, status_page_id) VALUES (1, 1), (2, 1)",
    );

    const beat = db.prepare(
        "INSERT INTO heartbeat (important, monitor_id, status, time, ping) VALUES (0, ?, ?, ?, ?)",
    );
    if (version === 1) {
        const t = (n: number, h: number) => `${day(n)} ${String(h).padStart(2, "0")}:00:00.000`;
        beat.run(2, 1, t(1, 1), 100);
        beat.run(2, 1, t(1, 2), 300);
        beat.run(2, 0, t(1, 3), null);
        beat.run(2, 2, t(1, 4), null);
        beat.run(2, 3, t(1, 5), null);
        beat.run(3, 1, t(2, 1), 20);
        beat.run(2, 1, t(120, 1), 50);
    } else {
        const ts = (n: number) => Math.floor((NOW - n * DAY) / 1000 / 86_400) * 86_400;
        db.run(
            "INSERT INTO stat_daily (monitor_id, timestamp, ping, up, down) VALUES (2, ?, 200, 9, 1), (2, ?, 100, 5, 0), (3, ?, 10, 3, 0)",
            [ts(1), ts(200), ts(3)],
        );
        db.run(
            "INSERT INTO monitor (id, name, type, url, json_path, expected_value, interval, active) VALUES (5, 'Q', 'json-query', 'https://q.example.com/', 'a.b', 'x', 60, 1)",
        );
    }
    db.close();
    const bytes = Uint8Array.from(readFileSync(path));
    rmSync(dir, { recursive: true, force: true });
    return bytes;
}

describe("Uptime Kuma backup", () => {
    const plan = parseKumaBackup(fixture("kuma-1.23-backup.json"));
    const spec = (name: string) => plan.monitors.find((m) => m.spec.name === name)!;

    it("maps each monitor type to ours and skips the rest with a reason", () => {
        expect(plan.monitors.map((m) => `${m.spec.name}:${m.spec.type ?? "tcp"}`)).toEqual([
            "Website:http",
            "Landing keyword:http",
            "API health:http",
            "Postgres port:tcp",
            "Gateway ping:ping",
            "MX records:dns",
            "Nightly backup:push",
        ]);
        expect(plan.skipped.map((s) => `${s.kind}:${s.name}:${s.reason}`)).toEqual([
            "channel:Phone:signal notifications are not supported",
            "monitor:Redis:database monitors are not supported",
            "monitor:Container:docker monitors are not supported",
        ]);
    });

    it("imports an apprise notification only when its URL names an Apprise API server", () => {
        const notification = (id: number, appriseURL: string, title = "") => ({
            id,
            name: `n${id}`,
            config: JSON.stringify({ type: "apprise", appriseURL, title }),
        });
        const made = parseKumaBackup(
            JSON.stringify({
                version: "1.23.0",
                notificationList: [
                    notification(1, "apprise://apprise:8000/team", "Custom"),
                    notification(
                        2,
                        "apprises://me:p%40ss@a.test/sub/team?tags=ops&+X-Token=HDRSECRET",
                    ),
                    notification(3, "discord://1/SECRETTOKEN"),
                    notification(4, "apprise://a.test/team discord://1/SECRETTOKEN"),
                    notification(5, "apprise://a.test"),
                    notification(6, "apprise://a.test/team,discord://1/SECRETTOKEN"),
                    notification(7, "apprise://a.test,discord://1/SECRETTOKEN"),
                    notification(8, "apprise://a.test/team;slack://SECRETAAA/SECRETBBB/SECRETCCC"),
                    notification(9, "apprise://a.test/team;slack:/SECRETAAA/SECRETBBB"),
                    notification(10, "apprise://a.test/team%20slack://SECRETAAA/SECRETBBB"),
                    notification(11, "apprise://a.test;SECRETAAA/team"),
                    notification(12, "apprise://me:12/SECRETAAA@a.test/team"),
                    notification(13, "apprise://a.test/team?tags=ops|SECRETAAA/SECRETBBB"),
                ],
                monitorList: [],
            }),
        );
        expect(made.channels.map((c) => [c.kind, c.config])).toEqual([
            ["apprise", { server: "http://apprise:8000", key: "team" }],
            [
                "apprise",
                { server: "https://a.test/sub", key: "team", tag: "ops", login: "me:p@ss" },
            ],
        ]);
        expect(made.skipped.map((s) => s.name)).toEqual(
            [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13].map((id) => `n${id}`),
        );
        for (const s of made.skipped) {
            expect(s.reason).toStartWith("apprise notifications need an Apprise API server");
            expect(s.reason).not.toContain("SECRETTOKEN");
        }
        expect(made.warnings).toContain(
            "Channel settings that were not copied: n1 (custom title), n2 (custom headers in the URL)",
        );
        expect(made.warnings.join()).not.toContain("HDRSECRET");
    });

    it("carries the options: retries, intervals, status codes, keyword, json query, group, tags, paused", () => {
        expect(spec("Website").spec).toMatchObject({
            retries: 2,
            retryIntervalSec: 30,
            resendMinutes: 10,
            timeoutMs: 48_000,
            acceptedStatus: "200-299,301",
            headers: [{ name: "X-Env", value: "prod" }],
            group: "Production",
            tags: [{ name: "web", color: "#059669" }],
        });
        expect(spec("Landing keyword").spec).toMatchObject({
            keyword: "Welcome",
            keywordMode: "exclude",
            followRedirects: false,
        });
        expect(spec("API health")).toMatchObject({
            paused: true,
            spec: {
                jsonPath: "status",
                jsonOp: "==",
                jsonExpected: "ok",
                tags: [{ name: "api:v1" }],
            },
        });
        expect(spec("MX records").spec).toMatchObject({ dnsType: "MX", dnsServer: "1.1.1.1" });
    });

    it("links monitors to their notifications by old id, and reads the JSON string configs", () => {
        expect(spec("Website").channelRefs).toEqual(["n:1", "n:2", "n:3"]);
        expect(plan.channels.map((c) => [c.ref, c.kind, c.config])).toEqual([
            ["n:1", "discord", { url: "https://discord.com/api/webhooks/1/abc" }],
            ["n:2", "pagerduty", { routingKey: "R0UTINGKEY1234567890" }],
            ["n:4", "webhook", { url: "https://hooks.example.com/in", headers: "X-Token: s3cret" }],
        ]);
    });

    it("refuses what is not a backup, in words", () => {
        expect(() => parseKumaBackup("{nope")).toThrow(ImportError);
        expect(() => parseKumaBackup({ hello: 1 })).toThrow(/Settings > Backup/);
    });
});

describe("Uptime Kuma database", () => {
    it("reads a 1.x database: monitors, links, tags, pages with domain, maintenance and 90 days of heartbeats per day", () => {
        const plan = parseKumaDb(kumaDb(1), NOW);
        expect(plan.monitors.map((m) => m.spec.name)).toEqual(["Site", "DB"]);
        expect(plan.monitors[0]).toMatchObject({
            channelRefs: ["n:1"],
            spec: {
                group: "Prod",
                tags: [{ name: "env:prod", color: "#059669" }],
                retries: 1,
                resendMinutes: 5,
            },
        });
        expect(plan.skipped.map((s) => s.name)).toEqual(["Docker thing", "Cron"]);
        expect(plan.statusPages).toEqual([
            expect.objectContaining({
                title: "Acme status",
                slug: "main",
                theme: "dark",
                footer: "Thanks",
                domain: "status.acme.dev",
                groups: [{ name: "Web", monitorRefs: ["m:2", "m:3"] }],
            }),
        ]);
        const [weekly, once] = plan.maintenance;
        expect(weekly).toMatchObject({
            kind: "weekly",
            startTime: "02:00",
            durationMin: 120,
            timezone: "Europe/Berlin",
            weekdays: [0, 1],
            monitorRefs: ["m:2"],
        });
        expect(once).toMatchObject({
            kind: "once",
            startsAt: Date.UTC(2026, 6, 1, 10),
            endsAt: Date.UTC(2026, 6, 1, 12),
        });
        expect(plan.history.sort((a, b) => a.day.localeCompare(b.day))).toEqual([
            { monitorRef: "m:3", day: day(2), total: 1, up: 1, latencySum: 20 },
            { monitorRef: "m:2", day: day(1), total: 3, up: 2, latencySum: 400 },
        ]);
        expect(readdirSync(tmpdir()).filter((f) => f.startsWith("wakebird-import-"))).toEqual([]);
    });

    it("reads a 2.x database from stat_daily, and its json-query columns", () => {
        const plan = parseKumaDb(kumaDb(2), NOW);
        expect(plan.monitors.find((m) => m.spec.name === "Q")!.spec).toMatchObject({
            jsonPath: "a.b",
            jsonExpected: "x",
        });
        expect(plan.history.map((h) => [h.monitorRef, h.total, h.up, h.latencySum]).sort()).toEqual(
            [
                ["m:2", 10, 9, 1800],
                ["m:3", 3, 3, 30],
            ],
        );
    });

    it("refuses a file that is not a database, and a database that is not Uptime Kuma's", () => {
        expect(() => parseKumaDb(new TextEncoder().encode("hello"))).toThrow(/not an SQLite/);
        const dir = mkdtempSync(join(tmpdir(), "other-"));
        const db = new Database(join(dir, "x.db"));
        db.run("CREATE TABLE a (x)");
        const bytes = db.serialize();
        db.close();
        rmSync(dir, { recursive: true, force: true });
        expect(() => parseKumaDb(bytes)).toThrow(/no monitor table/);
    });
});

describe("Gatus config", () => {
    const plan = parseGatusConfig(fixture("gatus.yaml"));
    const spec = (name: string) => plan.monitors.find((m) => m.spec.name === name)!;

    it("maps the scheme to a type, and conditions to options", () => {
        expect(spec("website").spec).toMatchObject({
            type: "http",
            group: "core",
            intervalSec: 60,
            timeoutMs: 5000,
            ignoreTls: true,
            followRedirects: false,
            acceptedStatus: "200,204",
            maxResponseMs: 300,
            jsonPath: "status",
            jsonOp: "==",
            jsonExpected: "UP",
            retries: 4,
        });
        expect(spec("api").spec).toMatchObject({
            method: "POST",
            body: '{"ping":true}',
            headers: [{ name: "Authorization", value: "Bearer abc" }],
            acceptedStatus: "200-299",
            keyword: "pong",
            keywordMode: "include",
            intervalSec: 30,
        });
        expect(spec("database").spec).toMatchObject({
            url: "tcp://db.example.org:5432",
            intervalSec: 300,
        });
        expect(spec("gateway").spec).toMatchObject({ type: "ping", url: "gw.example.org" });
        expect(spec("dns").spec).toMatchObject({
            type: "dns",
            url: "example.org",
            dnsType: "A",
            dnsServer: "1.1.1.1",
            keyword: "93.184.216.34",
        });
    });

    it("makes a certificate condition a monitor of its own, and an external endpoint a push monitor", () => {
        expect(spec("website certificate").spec).toMatchObject({
            type: "cert",
            certWarnDays: 10,
            group: "core",
        });
        expect(spec("nightly-job").spec).toMatchObject({
            type: "push",
            intervalSec: 86_400,
            group: "jobs",
        });
        expect(plan.skipped).toEqual([
            { kind: "monitor", name: "broker", reason: "ssh endpoints are not supported" },
        ]);
    });

    it("builds channels from alerting, and keeps unresolved placeholders with a warning", () => {
        expect(plan.channels.map((c) => [c.kind, c.sendOnRecovery])).toEqual([
            ["slack", true],
            ["discord", false],
            ["telegram", false],
        ]);
        expect(plan.channels[1]!.config.url).toBe("${DISCORD_WEBHOOK}");
        expect(plan.warnings.some((w) => w.includes("placeholder"))).toBe(true);
        expect(spec("website").channelRefs).toHaveLength(2);
        expect(spec("telegram-only").channelRefs).toHaveLength(1);
    });

    it("turns the maintenance block into a weekly window over every monitor", () => {
        expect(plan.maintenance).toEqual([
            expect.objectContaining({
                kind: "weekly",
                startTime: "23:00",
                durationMin: 60,
                timezone: "Europe/Berlin",
                weekdays: [1, 4],
            }),
        ]);
        expect(plan.maintenance[0]!.monitorRefs).toHaveLength(plan.monitors.length);
    });

    it("reads number, pattern and range conditions", () => {
        const plan = parseGatusConfig(`endpoints:
  - name: a
    url: https://a.example.com
    conditions:
      - "[STATUS] >= 200"
      - "[STATUS] < 400"
      - "[BODY].items[0].name == pat(*x*)"
  - name: b
    url: https://b.example.com
    conditions:
      - "[BODY] != pat(*error*)"
      - "len([BODY].items) > 0"
`);
        expect(plan.monitors[0]!.spec).toMatchObject({
            acceptedStatus: "200-399",
            jsonPath: "items[0].name",
            jsonOp: "regex",
            jsonExpected: "^.*x.*$",
        });
        expect(plan.monitors[1]!.spec).toMatchObject({ keyword: "error", keywordMode: "exclude" });
        expect(plan.warnings.some((w) => w.includes("len([BODY].items)"))).toBe(true);
    });

    it("refuses YAML that is not a Gatus config", () => {
        expect(() => parseGatusConfig("a: [")).toThrow(ImportError);
        expect(() => parseGatusConfig("hello: world")).toThrow(/no endpoints/);
    });
});

describe("Checkmate export", () => {
    const plan = parseCheckmateExport(fixture("checkmate-export.json"));
    const spec = (name: string) => plan.monitors.find((m) => m.spec.name === name)!;

    it("converts milliseconds and maps types, advanced matching and custom up codes", () => {
        expect(spec("Marketing site").spec).toMatchObject({
            intervalSec: 60,
            acceptedStatus: "200-299,401",
            jsonPath: "data.status",
            jsonOp: "==",
            jsonExpected: "ok",
            group: "web",
            tags: [{ name: "prod" }, { name: "edge" }],
        });
        expect(spec("Search page")).toMatchObject({
            paused: true,
            spec: { keyword: "Results", keywordMode: "include", intervalSec: 120 },
        });
        expect(spec("Mail port").spec.url).toBe("tcp://mail.example.net:587");
        expect(spec("Edge ping").spec).toMatchObject({ type: "ping", url: "edge.example.net" });
        expect(spec("DNS TXT").spec).toMatchObject({
            type: "dns",
            dnsType: "TXT",
            dnsServer: "8.8.8.8",
        });
        expect(spec("Cron heartbeat").spec).toMatchObject({ type: "push", intervalSec: 3600 });
        expect(spec("Live socket").spec.type).toBe("websocket");
        expect(plan.skipped.map((s) => s.reason)).toEqual([
            "hardware (agent) monitors are not supported",
            "docker monitors are not supported",
        ]);
    });

    it("takes a bare list too, and refuses what has no monitors", () => {
        expect(
            parseCheckmateExport([{ name: "x", type: "ping", url: "h.example.com" }]).monitors,
        ).toHaveLength(1);
        expect(() => parseCheckmateExport({ success: true })).toThrow(ImportError);
    });
});

const open = (options: Parameters<typeof openApp>[0] = {}) =>
    openApp({ maxConnections: 1, ...options });
type Opened = Awaited<ReturnType<typeof open>>;

const upload = (
    x: Opened,
    who: Account,
    fields: Record<string, string>,
    file?: { name: string; bytes: BlobPart },
) => {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    if (file) form.append("file", new File([file.bytes], file.name));
    return x.app.handle(
        new Request("http://localhost/api/uptime/import-preview", {
            method: "POST",
            headers: { cookie: who.cookie, origin: "http://localhost:5179" },
            body: form,
        }),
    );
};
const previewOf = async (
    x: Opened,
    who: Account,
    fields: Record<string, string>,
    file?: { name: string; bytes: BlobPart },
) => {
    const response = await upload(x, who, fields, file);
    if (response.status !== 200)
        throw new Error(`preview answered ${response.status}: ${await response.text()}`);
    return (await response.json()) as any;
};

const makeKey = (who: Account, access: "read" | "write") =>
    who.call<{ key: string }>("/api/uptime/create-api-key", { name: "agent", access });
const tool = async (x: Opened, key: string, name: string, args: Record<string, unknown>) => {
    const response = await x.send(
        "/mcp",
        "POST",
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
        { accept: "application/json, text/event-stream", "x-api-key": key },
    );
    const json = (await response.json()) as any;
    const text = json.result.content[0].text as string;
    return {
        isError: json.result.isError === true,
        text,
        data: json.result.isError ? null : JSON.parse(text),
    };
};

describeDatabase("importing", () => {
    it("previews without creating anything, then applies: channels linked, monitors made, an unsupported one skipped", async () => {
        const x = await open();
        const ann = await x.signUp();
        const preview = await previewOf(
            x,
            ann,
            { source: "uptime-kuma" },
            { name: "backup.json", bytes: fixture("kuma-1.23-backup.json") },
        );
        expect(preview.counts).toMatchObject({ monitors: 7, channels: 3, pages: 0, windows: 0 });
        expect(preview.skipped).toHaveLength(3);
        expect(JSON.stringify(preview)).not.toContain("R0UTINGKEY");
        expect(await x.rows(monitors)).toHaveLength(0);

        const report = await ann.call("/api/uptime/import-apply", { token: preview.token });
        expect(report.created).toEqual({ monitors: 7, channels: 3, pages: 0, windows: 0 });
        expect(report.errors).toEqual([]);
        expect(report.pushUrls).toHaveLength(1);
        expect(report.pushUrls[0].url).toMatch(/^http:\/\/localhost:5179\/api\/push\/.{16,}/);

        const made = await x.rows(monitors);
        const site = made.find((m: any) => m.name === "Website");
        const kinds = (await x.rows(channels)).map((c: any) => [c.id, c.kind]);
        expect(
            site.channelIds.map((id: string) => kinds.find(([c]: any) => c === id)[1]).sort(),
        ).toEqual(["discord", "pagerduty"]);
        expect(site).toMatchObject({
            retries: 2,
            group: "Production",
            acceptedStatus: "200-299,301",
            resendMinutes: 10,
        });
        expect(made.find((m: any) => m.name === "API health").paused).toBe(true);
        expect(made.find((m: any) => m.name === "Nightly backup").pushToken).toBeTruthy();
        const again = await ann.raw("/api/uptime/import-apply", { token: preview.token });
        expect(again.status).toBe(400);
    });

    it("the preview says which channels cannot be saved: a login in the server address", async () => {
        const x = await open();
        const ann = await x.signUp();
        const notification = (id: number, name: string, config: Record<string, string>) => ({
            id,
            name,
            config: JSON.stringify({ name, ...config }),
        });
        const text = JSON.stringify({
            version: "1.23.0",
            notificationList: [
                notification(1, "N", {
                    type: "ntfy",
                    ntfyserverurl: "https://me:PASSWORD@ntfy.example.com",
                    ntfytopic: "ops",
                }),
                notification(2, "G", {
                    type: "gotify",
                    gotifyserverurl: "https://me:PASSWORD@gotify.example.com",
                    gotifyapplicationToken: "t",
                }),
                notification(3, "M", {
                    type: "matrix",
                    homeserverUrl: "https://me:PASSWORD@matrix.example.com",
                    internalRoomId: "!r:example.com",
                    accessToken: "t",
                }),
                notification(4, "Fine", {
                    type: "ntfy",
                    ntfyserverurl: "https://ntfy.example.com",
                    ntfytopic: "ops",
                }),
            ],
            monitorList: [
                {
                    id: 1,
                    name: "Site",
                    type: "http",
                    url: "https://site.example.com/",
                    interval: 60,
                    active: 1,
                    headers: JSON.stringify({ "Content-Length": "3", "X-Env": "prod" }),
                    notificationIDList: { 1: true, 4: true },
                },
            ],
        });
        const preview = await previewOf(x, ann, { source: "uptime-kuma", text });
        expect(preview.channels).toEqual([{ name: "Fine", kind: "ntfy" }]);
        expect(preview.counts.channels).toBe(1);
        expect(preview.skipped).toEqual(
            ["N", "G", "M"].map((name) => ({
                kind: "channel",
                name,
                reason: expect.stringContaining("without a login"),
            })),
        );
        expect(JSON.stringify(preview)).not.toContain("PASSWORD");
        expect(preview.warnings).toContainEqual(expect.stringContaining("header"));

        const report = await ann.call("/api/uptime/import-apply", { token: preview.token });
        expect(report.created).toMatchObject({ monitors: 1, channels: 1 });
        expect(report.errors).toEqual([]);
        const [site] = await x.rows(monitors);
        expect(site.headers).toEqual([{ name: "X-Env", value: "prod" }]);
        expect(site.channelIds).toHaveLength(1);
    });

    it("imports a monitor with a tag cut in the middle of an emoji, and a NUL byte in its name", async () => {
        const x = await open();
        const ann = await x.signUp();
        const backup = JSON.parse(fixture("kuma-1.23-backup.json"));
        const site = backup.monitorList.find((m: any) => m.name === "Website");
        site.name = "Web\0site";
        site.tags = [{ name: `${"x".repeat(29)}\u{1f525}`, color: "#059669" }];
        backup.monitorList = [site];
        const text = JSON.stringify(backup);
        const { token } = await previewOf(x, ann, { source: "uptime-kuma", text });
        const report = await ann.call("/api/uptime/import-apply", { token });
        expect(report.errors).toEqual([]);
        expect(await x.rows(monitors)).toMatchObject([
            { name: "Website", tags: [{ name: `${"x".repeat(29)}\ufffd` }] },
        ]);
    });

    it("skips what is already there, and says so, when the same file is imported twice", async () => {
        const x = await open();
        const ann = await x.signUp();
        const run = async () => {
            const p = await previewOf(x, ann, { source: "gatus", text: fixture("gatus.yaml") });
            return ann.call("/api/uptime/import-apply", { token: p.token });
        };
        const first = await run();
        expect(first.created.monitors).toBe(8);
        const second = await run();
        expect(second.created).toMatchObject({ monitors: 1, channels: 0 });
        expect(
            second.skipped.filter(
                (s: any) => s.kind === "monitor" && /already there/.test(s.reason),
            ),
        ).toHaveLength(7);
        expect(
            second.skipped.filter(
                (s: any) => s.kind === "channel" && /already there/.test(s.reason),
            ),
        ).toHaveLength(2);
    });

    it("applies Gatus: a placeholder URL is left out before the import and the rest goes on, with the weekly window and its interval", async () => {
        const x = await open();
        const ann = await x.signUp();
        const p = await previewOf(x, ann, { source: "gatus", text: fixture("gatus.yaml") });
        const report = await ann.call("/api/uptime/import-apply", { token: p.token });
        expect(p.skipped.map((s: any) => `${s.kind}:${s.name}`)).toContain("channel:Discord");
        expect(report.errors).toEqual([]);
        expect(report.created).toMatchObject({ channels: 2, windows: 1 });
        const windows = await x.rows(maintenance);
        expect(windows[0]).toMatchObject({
            kind: "weekly",
            weekdays: [1, 4],
            timezone: "Europe/Berlin",
        });
        expect(windows[0].monitorIds.length).toBe(report.created.monitors);
        const made = await x.rows(monitors);
        expect(made.find((m: any) => m.name === "api").intervalSec).toBe(30);
        expect(report.warnings.some((w: string) => /slowed/.test(w))).toBe(false);
    });

    it("brings a kuma.db with its pages, windows and history, and tells what the custom domain needs", async () => {
        const x = await open();
        const ann = await x.signUp();
        const bytes = kumaDb(1);
        const p = await previewOf(x, ann, { source: "uptime-kuma" }, { name: "kuma.db", bytes });
        expect(p.counts).toMatchObject({ monitors: 2, pages: 1, windows: 2, historyDays: 2 });
        const report = await ann.call("/api/uptime/import-apply", { token: p.token });
        expect(report.errors).toEqual([]);
        expect(report.created).toEqual({ monitors: 2, channels: 1, pages: 1, windows: 2 });
        expect(report.domains).toEqual([
            expect.objectContaining({
                domain: "status.acme.dev",
                record: "_wakebird.status.acme.dev",
            }),
        ]);
        const [page] = await x.rows(statusPages);
        const made = await x.rows(monitors);
        expect(page).toMatchObject({
            slug: "main",
            title: "Acme status",
            theme: "dark",
            domain: "status.acme.dev",
        });
        expect(page.groups).toEqual([{ name: "Web", monitorIds: made.map((m: any) => m.id) }]);
        const stats = await x.rows(dailyStats);
        expect(stats).toHaveLength(2);
        const site = made.find((m: any) => m.name === "Site");
        expect(stats.find((s: any) => s.monitorId === site.id)).toMatchObject({
            total: 3,
            up: 2,
            latencySum: 400,
        });
        const maint = await x.rows(maintenance);
        expect(maint.find((w: any) => w.title === "Once").monitorIds).toHaveLength(2);
    });

    it("gives a page's address another one when it is taken, and does not keep history of a monitor that was already there", async () => {
        const x = await open();
        const ann = await x.signUp();
        const bob = await x.signUp();
        const bytes = kumaDb(1);
        const apply = async (who: Account) =>
            who.call("/api/uptime/import-apply", {
                token: (
                    await previewOf(x, who, { source: "uptime-kuma" }, { name: "kuma.db", bytes })
                ).token,
            });
        await apply(ann);
        const report = await apply(bob);
        expect(report.created.pages).toBe(1);
        const slugs = (await x.rows(statusPages)).map((p: any) => p.slug).sort();
        expect(slugs).toEqual(["acme-status", "main"]);
        const again = await apply(ann);
        expect(again.created.monitors).toBe(0);
        expect(await x.rows(dailyStats)).toHaveLength(4);
    });

    it("creates both when two monitors of one file watch the same target, and says when a page moved", async () => {
        const x = await open();
        const [ann, bob] = [await x.signUp(), await x.signUp()];
        const text = JSON.stringify({
            monitorList: [
                { id: 1, name: "Up", type: "http", url: "https://site.example.com/" },
                {
                    id: 2,
                    name: "Says hello",
                    type: "keyword",
                    keyword: "hello",
                    url: "https://site.example.com/",
                },
            ],
        });
        const run = async () => {
            const { token } = await previewOf(x, ann, { source: "uptime-kuma", text });
            return ann.call("/api/uptime/import-apply", { token });
        };
        expect((await run()).created.monitors).toBe(2);
        const again = await run();
        expect(again.created.monitors).toBe(0);
        expect(again.skipped).toHaveLength(2);

        const file = { name: "kuma.db", bytes: kumaDb(1) };
        const reports = [];
        for (const who of [ann, bob]) {
            const { token } = await previewOf(x, who, { source: "uptime-kuma" }, file);
            reports.push(await who.call("/api/uptime/import-apply", { token }));
        }
        const moved = /Acme status: the address \/status\/main is taken, so the page is at /;
        expect(reports[0].warnings.some((w: string) => moved.test(w))).toBe(false);
        expect(reports[1].warnings.some((w: string) => moved.test(w))).toBe(true);
    });

    it("lets a member preview but not apply", async () => {
        const x = await open();
        const owner = await x.signUp();
        const eve = await x.signUp();
        const sent = await owner.raw("/api/auth/organization/invite-member", {
            email: eve.email,
            role: "member",
            organizationId: owner.orgId,
        });
        const { id } = (await sent.json()) as { id: string };
        await eve.raw("/api/auth/organization/accept-invitation", { invitationId: id });
        const p = await previewOf(x, eve, { source: "gatus", text: fixture("gatus.yaml") });
        expect((await eve.raw("/api/uptime/import-apply", { token: p.token })).status).toBe(403);
        expect(await x.rows(monitors)).toHaveLength(0);
    });

    it("answers a bad file with a sentence, and keeps a preview to its own organization", async () => {
        const x = await open();
        const ann = await x.signUp();
        const bob = await x.signUp();
        const bad = await upload(x, ann, { source: "gatus", text: "nope: 1" });
        expect(bad.status).toBe(400);
        expect(await bad.text()).toMatch(/no endpoints/);
        const p = await previewOf(x, ann, { source: "gatus", text: fixture("gatus.yaml") });
        expect((await bob.raw("/api/uptime/import-apply", { token: p.token })).status).toBe(400);
        expect((await ann.raw("/api/uptime/import-apply", { token: p.token })).status).toBe(200);
    });

    it("pulls from a running Checkmate through the SSRF guard, and never stores the password", async () => {
        const seen: { path: string; auth: string | null; body: string }[] = [];
        const server = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            async fetch(request) {
                const path = new URL(request.url).pathname;
                seen.push({
                    path,
                    auth: request.headers.get("authorization"),
                    body: await request.text(),
                });
                const json = (data: unknown) => Response.json({ success: true, msg: "ok", data });
                if (path === "/api/v1/auth/login") return json({ token: "jwt-123", user: {} });
                if (request.headers.get("authorization") !== "Bearer jwt-123")
                    return new Response("no", { status: 401 });
                if (path === "/api/v1/monitors/team")
                    return json({
                        monitors: JSON.parse(fixture("checkmate-export.json")).data.slice(0, 2),
                        count: 2,
                    });
                if (path === "/api/v1/notifications/team")
                    return json([
                        {
                            _id: "66b000000000000000000001",
                            notificationName: "Team Slack",
                            type: "slack",
                            address: "https://hooks.slack.com/services/A/B/C",
                        },
                    ]);
                if (path === "/api/v1/status-page/team")
                    return json([
                        {
                            companyName: "Example",
                            url: "example",
                            monitors: [{ _id: "66a000000000000000000001" }],
                        },
                    ]);
                if (path === "/api/v1/maintenance-window/team")
                    return json({
                        maintenanceWindows: [
                            {
                                name: "Patch",
                                active: true,
                                start: "2026-08-01T01:00:00Z",
                                end: "2026-08-01T03:00:00Z",
                                repeat: 604_800_000,
                                monitors: ["66a000000000000000000001"],
                            },
                            {
                                name: "Nightly",
                                active: true,
                                start: "2026-08-01T01:00:00Z",
                                end: "2026-08-01T03:00:00Z",
                                repeat: 604_800_000,
                                monitorIds: ["66a000000000000000000002"],
                            },
                        ],
                    });
                return new Response("missing", { status: 404 });
            },
        });
        try {
            const x = await open({ net: fakeNet({ "checkmate.test": ["127.0.0.1"] }, () => true) });
            const ann = await x.signUp();
            const p = await previewOf(x, ann, {
                source: "checkmate",
                baseUrl: `http://checkmate.test:${server.port}`,
                email: "me@example.com",
                password: "hunter2-hunter2",
            });
            expect(p.counts).toMatchObject({ monitors: 2, channels: 1, pages: 1, windows: 1 });
            // Checkmate's page does not show the title and times of a window. Wakebird's would.
            expect(p.skipped).toContainEqual({
                kind: "window",
                name: "Patch",
                reason: "it would show on the status page Example, where it was not public",
            });
            expect(seen[0]).toMatchObject({ path: "/api/v1/auth/login" });
            expect(JSON.parse(seen[0]!.body)).toEqual({
                email: "me@example.com",
                password: "hunter2-hunter2",
            });
            const report = await ann.call("/api/uptime/import-apply", { token: p.token });
            expect(report.created).toEqual({ monitors: 2, channels: 1, pages: 1, windows: 1 });
            const [first] = (await x.rows(monitors)).filter(
                (m: any) => m.name === "Marketing site",
            );
            expect(first.channelIds).toHaveLength(1);
            expect((await x.rows(maintenance))[0]).toMatchObject({
                kind: "weekly",
                weekdays: [6],
                startTime: "01:00",
                durationMin: 120,
            });
            const stored = JSON.stringify([
                await x.rows(monitors),
                await x.rows(channels),
                await x.rows(statusPages),
            ]);
            expect(stored).not.toContain("hunter2");
        } finally {
            server.stop(true);
        }
    });

    it("does not pull from a private address, nor say why in a way that leaks", async () => {
        const x = await open({
            net: fakeNet({ "inside.test": ["10.0.0.5"] }, (a) => !a.startsWith("10.")),
        });
        const ann = await x.signUp();
        const response = await upload(x, ann, {
            source: "checkmate",
            baseUrl: "http://inside.test:8080",
            email: "a@example.com",
            password: "whatever-password",
        });
        expect(response.status).toBe(400);
        expect(await response.text()).toMatch(/private or reserved/);
    });

    it("refuses a wrong Checkmate password in a sentence", async () => {
        const server = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: () => new Response("{}", { status: 401 }),
        });
        try {
            const x = await open({ net: fakeNet({ "checkmate.test": ["127.0.0.1"] }, () => true) });
            const ann = await x.signUp();
            const response = await upload(x, ann, {
                source: "checkmate",
                baseUrl: `http://checkmate.test:${server.port}`,
                email: "a@example.com",
                password: "wrong-password",
            });
            expect(response.status).toBe(400);
            expect(await response.text()).toMatch(/refused that email and password/);
        } finally {
            server.stop(true);
        }
    });

    it("has an import_config tool: dry run shows the plan and writes nothing, the real run reports", async () => {
        const x = await open();
        const ann = await x.signUp();
        const { key } = await makeKey(ann, "write");
        const dry = await tool(x, key, "import_config", {
            source: "gatus",
            content: fixture("gatus.yaml"),
            dryRun: true,
        });
        expect(dry.data).toMatchObject({ dryRun: true, counts: { monitors: 8, channels: 2 } });
        expect(dry.text).not.toContain("hooks.slack.com");
        expect(await x.rows(monitors)).toHaveLength(0);
        const done = await tool(x, key, "import_config", {
            source: "checkmate",
            content: fixture("checkmate-export.json"),
        });
        expect(done.data).toMatchObject({ dryRun: false, created: { monitors: 7 } });
        expect(await x.rows(monitors)).toHaveLength(7);
        const bad = await tool(x, key, "import_config", { source: "gatus", content: "x: 1" });
        expect(bad.isError).toBe(true);
        expect(bad.text).toMatch(/no endpoints/);
    });

    it("keeps import_config from a read-only key", async () => {
        const x = await open();
        const ann = await x.signUp();
        const { key } = await makeKey(ann, "read");
        const refused = await tool(x, key, "import_config", {
            source: "gatus",
            content: fixture("gatus.yaml"),
        });
        expect(refused.isError).toBe(true);
        expect(await x.rows(monitors)).toHaveLength(0);
    });
});
