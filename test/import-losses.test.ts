import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { parseImport } from "../src/import";
import { parseCheckmate, parseCheckmateExport } from "../src/import-checkmate";
import { parseGatusConfig } from "../src/import-gatus";
import { parseKumaBackup, parseKumaDb } from "../src/import-kuma";
import type { Plan } from "../src/import-plan";
import { fakeNet } from "./helpers";

type Row = Record<string, unknown>;

/** A `kuma.db` with these rows. The names of the tables and columns are Uptime Kuma's own. */
function dbOf(tables: Record<string, Row[]>): Uint8Array {
    const db = new Database(":memory:");
    for (const [table, rows] of Object.entries(tables)) {
        const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))];
        db.run(`CREATE TABLE "${table}" (${columns.map((c) => `"${c}"`).join(", ")})`);
        const insert = db.prepare(
            `INSERT INTO "${table}" VALUES (${columns.map(() => "?").join(", ")})`,
        );
        for (const r of rows) insert.run(...columns.map((c) => (r[c] ?? null) as never));
    }
    const bytes = db.serialize();
    db.close();
    return bytes;
}
const site = (id: number, more: Row = {}): Row => ({
    id,
    name: `Site ${id}`,
    type: "http",
    url: `https://s${id}.example.com/`,
    interval: 60,
    active: 1,
    ...more,
});
const dns = (id: number, record: string, more: Row = {}): Row => ({
    id,
    name: `${record} record`,
    type: "dns",
    hostname: "example.com",
    dns_resolve_type: record,
    dns_resolve_server: "1.1.1.1",
    active: 1,
    ...more,
});
const names = (plan: Plan) => plan.monitors.map((m) => m.spec.name);
const skipped = (plan: Plan) => plan.skipped.map((s) => `${s.kind}:${s.name}:${s.reason}`);
/** The names after the one warning that starts this way. */
const warned = (plan: Plan, start: string) => {
    const found = plan.warnings.filter((w) => w.startsWith(start));
    expect(found).toHaveLength(1);
    return found[0]!.slice(found[0]!.lastIndexOf(": ") + 2);
};
const backup = (monitorList: unknown[], more: Row = {}) =>
    parseKumaBackup(JSON.stringify({ version: "1.23.17", monitorList, ...more }));

const WINDOW: Row = {
    id: 1,
    title: "Nightly",
    description: "",
    active: 1,
    strategy: "recurring-interval",
    interval_day: 1,
    start_time: "02:00",
    end_time: "03:00",
    timezone: "Europe/Berlin",
};

describe("Uptime Kuma: a record type that is not supported", () => {
    const records = ["CAA", "SRV", "PTR", "SOA"];
    const monitors = [site(1), ...records.map((r, i) => dns(i + 2, r)), site(6), site(7)];

    it("leaves out only that monitor of a kuma.db: later monitors, the page and the window stay", () => {
        const plan = parseKumaDb(
            dbOf({
                monitor: monitors,
                status_page: [{ id: 1, slug: "main", title: "Status" }],
                group: [{ id: 1, name: "Web", status_page_id: 1, weight: 1 }],
                monitor_group: [{ id: 1, monitor_id: 7, group_id: 1, weight: 1 }],
                maintenance: [WINDOW],
                monitor_maintenance: [{ id: 1, maintenance_id: 1, monitor_id: 6 }],
            }),
        );
        expect(names(plan)).toEqual(["Site 1", "Site 6", "Site 7"]);
        expect(skipped(plan)).toEqual(
            records.map((r) => `monitor:${r} record:${r} DNS records are not supported`),
        );
        expect(plan.statusPages[0]!.groups).toEqual([{ name: "Web", monitorRefs: ["m:7"] }]);
        expect(plan.maintenance).toMatchObject([{ title: "Nightly", monitorRefs: ["m:6"] }]);
    });

    it("leaves out only that monitor of a backup", () => {
        const plan = backup(monitors);
        expect(names(plan)).toEqual(["Site 1", "Site 6", "Site 7"]);
        expect(plan.skipped).toHaveLength(4);
    });
});

describe("Uptime Kuma: what cannot come along is named", () => {
    it("names the monitors with another sign-in, a proxy and other settings, once for each kind of loss", () => {
        const plan = backup([
            site(1, { authMethod: "mtls", tlsKey: "SECRET", tlsCert: "SECRET" }),
            site(2, { authMethod: "oauth2-cc", oauth_client_secret: "SECRET", proxyId: 1 }),
            site(3, {
                authMethod: "ntlm",
                basic_auth_user: "SECRET",
                basic_auth_pass: "SECRET",
                proxyId: 1,
                headers: '{"Bad Name": "SECRET"}',
            }),
            site(4, { method: "OPTIONS", cacheBust: true, ipFamily: "ipv6", maxredirects: 3 }),
            site(5, { timeout: 240, interval: 5, description: "x".repeat(501) }),
            { id: 7, name: "Job", type: "push", upsideDown: true },
            site(8, { accepted_statuscodes: ["200-299", "999"] }),
            { id: 6, name: "Gate", type: "ping", hostname: "gw.example.com", packetSize: 1000 },
        ]);
        expect(warned(plan, "The sign-in was not copied")).toBe(
            "Site 1 (a client certificate (mTLS)), Site 2 (OAuth2), Site 3 (NTLM)",
        );
        expect(warned(plan, "These monitors used a proxy")).toBe("Site 2, Site 3");
        expect(warned(plan, "The request method")).toBe("Site 4");
        expect(warned(plan, "Push monitors cannot be upside down")).toBe("Job");
        expect(warned(plan, "An accepted status code that is not one")).toBe("Site 8");
        expect(warned(plan, "Uptime Kuma added a random value")).toBe("Site 4");
        expect(warned(plan, "The choice between IPv4 and IPv6")).toBe("Site 4");
        expect(warned(plan, "The limit on redirects")).toBe("Site 4");
        expect(plan.warnings.find((w) => w.startsWith("Outside Wakebird's limits"))).toEndWith(
            "Site 5 (seconds between checks: 5 became 20, seconds of timeout: 240 became 60)",
        );
        expect(warned(plan, "Longer than Wakebird allows")).toBe("Site 5 (description)");
        expect(warned(plan, "The packet size and the number")).toBe("Gate");
        expect(JSON.stringify([plan.warnings, plan.skipped])).not.toContain("SECRET");
    });

    it("says nothing about a plain website with the values Uptime Kuma saves by itself", () => {
        const plan = backup([
            site(1, {
                authMethod: null,
                maxredirects: 10,
                accepted_statuscodes: ["200-299"],
                timeout: 48,
                packetSize: 56,
                proxyId: null,
                httpBodyEncoding: "json",
                expiryNotification: false,
                headers: null,
                body: null,
                tags: [],
                notificationIDList: {},
            }),
        ]);
        expect(plan.warnings).toEqual([expect.stringContaining("A backup JSON holds no")]);
        expect(plan.skipped).toEqual([]);
        expect(plan.monitors[0]!.spec.headers).toBeUndefined();
    });

    it("brings the sign-in and the body type that a header can carry, and a typed header wins", () => {
        const [bearer, xml, own] = backup([
            site(1, { authMethod: "bearer", bearer_token: "tok" }),
            site(2, { method: "POST", body: "<a/>", httpBodyEncoding: "xml" }),
            site(3, {
                authMethod: "basic",
                basic_auth_user: "me",
                basic_auth_pass: "pw",
                headers: '{"authorization": "Mine"}',
            }),
        ]).monitors.map((m) => m.spec.headers);
        expect(bearer).toEqual([{ name: "Authorization", value: "Bearer tok" }]);
        expect(xml).toEqual([{ name: "Content-Type", value: "text/xml; charset=utf-8" }]);
        expect(own).toEqual([{ name: "authorization", value: "Mine" }]);
    });

    it("names the settings of a notification that were not copied, and never their values", () => {
        const channel = (id: number, config: Row) => ({
            id,
            name: `N${id}`,
            config: JSON.stringify(config),
        });
        const plan = backup([], {
            notificationList: [
                channel(1, {
                    type: "discord",
                    discordWebhookUrl: "https://discord.com/api/webhooks/1/SECRET",
                    discordUsername: "SECRET",
                    discordChannelType: "channel",
                }),
                channel(2, {
                    type: "ntfy",
                    ntfytopic: "ops",
                    ntfyusername: "SECRET",
                    ntfypassword: "SECRET",
                }),
                channel(3, { type: "smtp", smtpTo: "a@x.co, b@x.co", smtpPassword: "SECRET" }),
            ],
        });
        expect(warned(plan, "Channel settings that were not copied")).toBe(
            "N1 (bot name), N2 (user name and password)",
        );
        expect(warned(plan, "An email channel has one address")).toBe("N3");
        expect(JSON.stringify([plan.warnings, plan.skipped])).not.toContain("SECRET");
    });

    it("names what a status page loses: its logo, other domains, settings, links, incidents and empty groups", () => {
        const plan = parseKumaDb(
            dbOf({
                monitor: [
                    site(1),
                    { id: 2, name: "All", type: "group", active: 1 },
                    site(3, { parent: 2 }),
                ],
                status_page: [
                    {
                        id: 1,
                        slug: "main",
                        title: "Acme",
                        icon: "/upload/logo1.png?t=1",
                        google_analytics_tag_id: "G-1",
                        show_powered_by: 0,
                    },
                    { id: 2, slug: "plain", title: "Plain", icon: "/icon.svg", show_powered_by: 1 },
                ],
                status_page_cname: [
                    { id: 1, status_page_id: 1, domain: "a.example.com" },
                    { id: 2, status_page_id: 1, domain: "b.example.com" },
                ],
                group: [
                    { id: 1, name: "Web", status_page_id: 1, weight: 1 },
                    { id: 2, name: "Old", status_page_id: 1, weight: 2 },
                ],
                monitor_group: [
                    { id: 1, monitor_id: 1, group_id: 1, weight: 1, send_url: 1 },
                    { id: 2, monitor_id: 2, group_id: 2, weight: 1, send_url: 0 },
                ],
                incident: [{ id: 1, title: "Outage", status_page_id: 1 }],
            }),
        );
        expect(warned(plan, "The logo was not copied")).toBe("Acme");
        expect(warned(plan, "A status page has one domain")).toBe("Acme (b.example.com)");
        expect(warned(plan, "Status page settings")).toBe("Acme (hiding “Powered by”, analytics)");
        expect(warned(plan, "Links from a status page")).toBe("Acme (Site 1)");
        expect(warned(plan, "Incidents posted")).toBe("Acme (1)");
        expect(warned(plan, "Groups with no imported monitor")).toBe("Acme (Old)");
        // Making its monitors public one by one is not the importer's to decide.
        expect(warned(plan, "A group of monitors cannot be one line")).toBe("Acme (All)");
        expect(plan.statusPages[0]!.groups).toEqual([{ name: "Web", monitorRefs: ["m:1"] }]);
    });

    it("counts what is set on a group for the monitors in it: paused, and under maintenance", () => {
        const plan = parseKumaDb(
            dbOf({
                monitor: [
                    { id: 1, name: "Outer", type: "group", active: 0 },
                    { id: 2, name: "Inner", type: "group", active: 1, parent: 1 },
                    site(3, { parent: 2 }),
                    site(4),
                    { id: 5, name: "Empty", type: "group", active: 1 },
                ],
                notification: [
                    {
                        id: 1,
                        name: "S",
                        config: '{"type":"slack","slackwebhookURL":"https://x.co/"}',
                    },
                ],
                monitor_notification: [{ id: 1, monitor_id: 1, notification_id: 1 }],
                maintenance: [WINDOW, { ...WINDOW, id: 2, title: "Alone" }],
                monitor_maintenance: [{ id: 1, maintenance_id: 1, monitor_id: 1 }],
            }),
        );
        expect(plan.monitors.map((m) => [m.spec.group, m.paused])).toEqual([
            ["Inner", true],
            [undefined, false],
        ]);
        expect(plan.maintenance).toMatchObject([{ title: "Nightly", monitorRefs: ["m:3"] }]);
        expect(skipped(plan)).toEqual([
            "monitor:Empty:the group has no monitor that can be imported",
            "window:Alone:none of its monitors can be imported",
        ]);
        expect(warned(plan, "Wakebird has no groups inside groups")).toBe("Inner (was in Outer)");
        expect(warned(plan, "A group sends no alerts of its own")).toBe("Outer");
    });

    it("reads a window in the time zone of the server, and says so when that is not known", () => {
        const file = (setting: Row[]) =>
            parseKumaDb(
                dbOf({
                    monitor: [site(1)],
                    maintenance: [{ ...WINDOW, timezone: "SAME_AS_SERVER" }],
                    monitor_maintenance: [{ id: 1, maintenance_id: 1, monitor_id: 1 }],
                    setting: [{ id: 1, key: "jwtSecret", value: "SECRET" }, ...setting],
                }),
            );
        const known = file([{ id: 2, key: "serverTimezone", value: '"Asia/Kolkata"' }]);
        expect(known.maintenance[0]!.timezone).toBe("Asia/Kolkata");
        expect(known.warnings.join()).not.toContain("time zone");
        const unknown = file([]);
        expect(unknown.maintenance[0]!.timezone).toBe("UTC");
        expect(warned(unknown, "The time zone of the server")).toBe("Nightly");
        expect(unknown.warnings.join()).not.toContain("SECRET");
    });
});

describe("Uptime Kuma: one bad row does not end the import", () => {
    it("keeps a monitor with broken status codes, headers or tags, names it, and goes on", () => {
        const plan = parseKumaDb(
            dbOf({
                monitor: [
                    site(1, { accepted_statuscodes_json: '["200-299"' }),
                    site(2, { headers: '{"X-Token": "SECRET"' }),
                    site(3),
                    site(4),
                ],
                tag: [
                    { id: 1, name: null, color: null },
                    { id: 2, name: "unused", color: "#059669" },
                ],
                monitor_tag: [
                    { id: 1, monitor_id: 3, tag_id: 1, value: "" },
                    { id: 2, monitor_id: 3, tag_id: 99, value: "" },
                ],
            }),
        );
        expect(names(plan)).toEqual(["Site 1", "Site 2", "Site 3", "Site 4"]);
        expect(plan.monitors[0]!.spec.acceptedStatus).toBe("200-299");
        expect(warned(plan, "The accepted status codes could not be read")).toBe("Site 1");
        expect(warned(plan, "The request headers could not be read")).toBe("Site 2");
        expect(warned(plan, "A tag could not be read")).toBe("Site 3");
        expect(warned(plan, "Tags that no monitor uses")).toBe("unused");
        expect(plan.warnings.join()).not.toContain("SECRET");
    });

    it("leaves out a notification, a window or an entry that cannot be read, by name", () => {
        const plan = parseKumaDb(
            dbOf({
                monitor: [site(1)],
                notification: [
                    { id: 1, name: "Broken", config: '{"type":"slack","token":"SECRET' },
                    {
                        id: 2,
                        name: "Fine",
                        config: '{"type":"slack","slackwebhookURL":"https://x.co/"}',
                    },
                ],
                maintenance: [
                    { ...WINDOW, title: "Bad", strategy: "recurring-weekday", weekdays: "[1," },
                    {
                        ...WINDOW,
                        id: 2,
                        title: "Good",
                        strategy: "recurring-weekday",
                        weekdays: "[1]",
                    },
                ],
                monitor_maintenance: [
                    { id: 1, maintenance_id: 1, monitor_id: 1 },
                    { id: 2, maintenance_id: 2, monitor_id: 1 },
                ],
            }),
        );
        expect(plan.channels.map((c) => c.name)).toEqual(["Fine"]);
        expect(plan.maintenance.map((w) => w.title)).toEqual(["Good"]);
        expect(skipped(plan)).toEqual([
            "channel:Broken:its settings could not be read",
            "window:Bad:its weekdays could not be read",
        ]);
        const odd = backup([null, "x", site(3)], { notificationList: "nope" });
        expect(names(odd)).toEqual(["Site 3"]);
        expect(skipped(odd)).toEqual([
            "channel:Every channel:the list could not be read",
            "monitor:Entry 1:it could not be read",
            "monitor:Entry 2:it could not be read",
        ]);
    });
});

describe("every importer", () => {
    it("says which monitors end up without a single alert channel", async () => {
        const text = JSON.stringify({
            notificationList: [
                { id: 1, name: "Phone", config: '{"type":"signal"}' },
                {
                    id: 2,
                    name: "Chat",
                    config: '{"type":"slack","slackwebhookURL":"https://x.co/"}',
                },
            ],
            monitorList: [
                site(1, { notificationIDList: { 1: true } }),
                site(2, { notificationIDList: { 1: true, 2: true } }),
                site(3),
            ],
        });
        const net = fakeNet({}, () => true);
        const plan = await parseImport({ source: "uptime-kuma", text }, net);
        expect(warned(plan, "None of their notification channels")).toBe("Site 1");
    });

    it("Gatus: names what is lost once for each kind, and shows no compared value or key", () => {
        const plan = parseGatusConfig(`
alerting:
  slack: { webhook-url: "https://x.co/SECRET", title: SECRET, overrides: [{ group: core, webhook-url: SECRET }] }
  twilio: { sid: SECRET }
ui: { title: Mine }
suites: [{ name: login-flow, endpoints: [] }]
endpoints:
  - name: srv
    url: 1.1.1.1
    dns: { query-name: example.com, query-type: SRV }
  - 7
  - name: a
    url: https://a.example.com
    interval: 10s
    client: { oauth2: { client-secret: SECRET }, proxy-url: "http://me:SECRET@proxy" }
    conditions: ["[BODY] == pat(*one*)", "[BODY] == pat(*SECRET*)", "len([BODY].items) > 0", "SECRET"]
    alerts: [{ type: slack }]
  - name: b
    url: https://b.example.com
    client: { proxy-url: "http://proxy" }
`);
        expect(names(plan)).toEqual(["a", "b"]);
        expect(skipped(plan)).toEqual([
            "monitor:srv:SRV DNS records are not supported",
            "monitor:Entry 2:it could not be read",
            "monitor:login-flow:suites are not supported",
        ]);
        expect(plan.monitors[0]!.spec.keyword).toBe("one");
        expect(warned(plan, "Conditions that Wakebird cannot check")).toBe(
            "a ([BODY], len([BODY].items), condition 4)",
        );
        expect(warned(plan, "Client settings that were not copied")).toBe(
            "a (oauth2, proxy-url), b (proxy-url)",
        );
        expect(warned(plan, "Alert settings that were not copied")).toBe("slack (title)");
        expect(warned(plan, "Some groups sent their alerts elsewhere")).toBe("slack (core)");
        expect(warned(plan, "Alert providers that no endpoint uses")).toBe("twilio");
        expect(warned(plan, "Settings of the Gatus server")).toBe("ui");
        expect(JSON.stringify([plan.warnings, plan.skipped])).not.toContain("SECRET");
    });

    it("Gatus: drops a condition whose meaning would turn around, break or never match", () => {
        const long = Array.from({ length: 100 }, (_, i) => `value-${i}`).join(", ");
        const plan = parseGatusConfig(`
endpoints:
  - { name: any, url: "https://a.example.com", conditions: ["[BODY] == any(a, b)"] }
  - { name: not, url: "https://b.example.com", conditions: ["[BODY].x != pat(*bad*)"] }
  - { name: long, url: "https://c.example.com", conditions: ["[BODY].x == any(${long})"] }
suites: nope
`);
        for (const { spec } of plan.monitors)
            expect([spec.keyword, spec.jsonPath, spec.jsonExpected]).toEqual([
                undefined,
                undefined,
                undefined,
            ]);
        expect(warned(plan, "Conditions that Wakebird cannot check")).toBe(
            "any ([BODY]), not ([BODY].x), long ([BODY].x)",
        );
        expect(skipped(plan)).toEqual(["monitor:Every suite:the list could not be read"]);
    });

    it("Gatus: keeps a usable body condition after one that says nothing, and names what became looser", () => {
        const plan = parseGatusConfig(`
endpoints:
  - { name: later, url: "https://a.example.com", conditions: ['[BODY] != ""', "[BODY] == pat(*ok*)"] }
  - { name: parts, url: "https://b.example.com", conditions: ["[BODY] != pat(*error*code*)"] }
  - { name: start, url: "https://c.example.com", conditions: ["[BODY] == pat(ok*)", "[BODY].v == \${VERSION}"] }
`);
        expect(plan.monitors.map((m) => m.spec.keyword)).toEqual(["ok", undefined, "ok"]);
        expect(warned(plan, "Conditions that Wakebird cannot check")).toBe(
            "later ([BODY]), parts ([BODY])",
        );
        expect(warned(plan, "Conditions were replaced")).toBe("start ([BODY])");
        expect(warned(plan, "Monitors with a ${...} placeholder")).toBe("start");
    });

    it("keeps every answer that passed before: a value at the limit, and any status in Gatus", () => {
        const gatus = parseGatusConfig(`
endpoints:
  - { name: a, url: "https://a.example.com", conditions: ["[CONNECTED] == true", "[BODY].n >= 1"] }
  - { name: b, url: "https://b.example.com", conditions: ["[BODY] != error"] }
  - { name: c, url: "https://c.example.com", conditions: ["[STATUS] != 500"] }
`);
        // It must not count a 500 as up.
        expect(gatus.monitors[2]!.spec.acceptedStatus).toBeUndefined();
        const more = parseGatusConfig(`
endpoints:
  - { name: d, url: "https://d.example.com", conditions: ["200 == [STATUS]", "[BODY].t > 24h"] }
  - { name: e, url: "https://e.example.com", conditions: ["[STATUS] < 600", "[BODY].a == [BODY].b"] }
  - { name: f, url: "https://f.example.com", conditions: ["[STATUS] >= 1"] }
external-endpoints:
  - { name: rare, token: SECRET }
`);
        expect(more.monitors.map((m) => m.spec.acceptedStatus)).toEqual([
            undefined,
            "100-599",
            "100-599",
            undefined,
        ]);
        expect(more.monitors.map((m) => m.spec.jsonPath)).toEqual(Array(4).fill(undefined));
        expect(more.monitors[3]!.paused).toBe(true);
        expect(more.warnings.some((w) => /waits for no heartbeat.*: rare$/.test(w))).toBe(true);
        expect(gatus.monitors[0]!.spec).toMatchObject({
            acceptedStatus: "100-599",
            jsonOp: ">",
            jsonExpected: "0",
        });
        expect(gatus.monitors[1]!.spec.keyword).toBeUndefined();
        const kuma = backup([
            site(1, {
                type: "json-query",
                jsonPath: "n",
                jsonPathOperator: "<=",
                expectedValue: "5",
            }),
        ]);
        expect(kuma.monitors[0]!.spec).toMatchObject({ jsonOp: "<", jsonExpected: "6" });
        expect(warned(kuma, "The comparison of a JSON value")).toBe("Site 1 (<= became <)");
    });

    it("Checkmate: does not look for a regular expression as if it were text", () => {
        const plan = parseCheckmateExport([
            {
                id: "1",
                name: "Api",
                type: "http",
                url: "https://api.example.com",
                useAdvancedMatching: true,
                matchMethod: "regex",
                expectedValue: "^ok.*$",
            },
        ]);
        expect(plan.monitors[0]!.spec.keyword).toBeUndefined();
        expect(warned(plan, "The expected value cannot be used")).toBe(
            "Api (a regular expression)",
        );
    });

    it("Uptime Kuma: reads a long JSON path at once, and cuts CSS by its bytes", () => {
        const query = (id: number, jsonPath: string) => site(id, { type: "json-query", jsonPath });
        const started = performance.now();
        const plan = backup([
            query(1, `${"a".repeat(60)} `.concat("!")),
            query(2, "$.data.items[0].status"),
            query(3, "$count(items)"),
        ]);
        expect(performance.now() - started).toBeLessThan(1000);
        expect(warned(plan, "The JSON query is an expression")).toBe("Site 1, Site 3");
        const page = { id: 1, slug: "main", title: "Main", custom_css: "é".repeat(10_000) };
        const db = parseKumaDb(
            dbOf({
                monitor: [site(1), dns(2, "A", { conditions: "null" })],
                status_page: [page, { id: 2, slug: "old", title: "Old", published: 0 }],
            }),
        );
        expect(db.statusPages.map((p) => p.customCss)).toEqual(["é".repeat(5120)]);
        expect(skipped(db)).toEqual([
            "page:Old:it is not published, and in Wakebird anyone could open it",
        ]);
        expect(db.warnings.join()).not.toContain("Conditions on DNS");
    });

    it("Checkmate: brings headers and the token of an export, and names what is lost", () => {
        const plan = parseCheckmateExport([
            { id: "1", name: "Caa", type: "dns", url: "example.com", dnsRecordType: "CAA" },
            null,
            {
                id: "2",
                name: "Api",
                type: "http",
                url: "https://api.example.com",
                secret: "SECRET",
                headers: [{ key: "X-Env", value: "prod" }],
                proxyId: "p1",
                tags: ["66a000000000000000000001"],
            },
        ]);
        expect(names(plan)).toEqual(["Api"]);
        expect(plan.monitors[0]!.spec.headers).toEqual([
            { name: "Authorization", value: "Bearer SECRET" },
            { name: "X-Env", value: "prod" },
        ]);
        expect(plan.monitors[0]!.spec.tags).toBeUndefined();
        expect(skipped(plan)).toEqual([
            "monitor:Caa:CAA DNS records are not supported",
            "monitor:Entry 2:it could not be read",
        ]);
        expect(warned(plan, "These monitors used a proxy")).toBe("Api");
        expect(warned(plan, "Checkmate does not give the names of tags")).toBe("Api");
        expect(plan.warnings.join()).not.toContain("SECRET");
    });

    it("Checkmate: does not make an unpublished page public, and finds the monitors of a window", () => {
        const plan = parseCheckmate({
            monitors: [{ id: "1", name: "Edge", type: "ping", url: "edge.example.com" }],
            statusPages: [
                { companyName: "Hidden", url: "hidden", isPublished: false, monitors: ["1"] },
                { companyName: "Open", url: "open", isPublished: true, monitors: ["1"], logo: {} },
            ],
            maintenance: [
                {
                    name: "Patch",
                    start: "2027-08-01T01:00:00Z",
                    end: "2027-08-01T03:00:00Z",
                    monitorIds: ["1"],
                },
            ],
        });
        expect(plan.statusPages.map((p) => p.title)).toEqual(["Open"]);
        expect(plan.skipped).toMatchObject([{ kind: "page", name: "Hidden" }]);
        expect(plan.maintenance[0]!.monitorRefs).toEqual(["m:1"]);
        expect(warned(plan, "The logo was not copied")).toBe("Open");
    });
});
