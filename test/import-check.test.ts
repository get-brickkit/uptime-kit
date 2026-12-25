import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseImport } from "../src/import";
import { parseCheckmate } from "../src/import-checkmate";
import { parseKumaDb } from "../src/import-kuma";
import { previewOf, type Plan } from "../src/import-plan";
import { maintenance, monitors, statusPages } from "../src/schema";
import { describeDatabase } from "./db";
import { dbOf, fakeNet, open } from "./helpers";

type Row = Record<string, unknown>;
const net = fakeNet({}, (address) => !address.startsWith("10."));
const left = (plan: Plan) => plan.skipped.map((s) => `${s.kind}:${s.name}:${s.reason}`);
const readDb = (tables: Record<string, Row[]>) =>
    parseImport({ source: "uptime-kuma", bytes: dbOf(tables) }, net);
const site = (id: number, more: Row = {}): Row => ({
    id,
    name: `Site ${id}`,
    type: "http",
    url: `https://s${id}.example.com/`,
    active: 1,
    ...more,
});
const WINDOW: Row = {
    title: "Firewall change",
    active: 1,
    strategy: "recurring-interval",
    interval_day: 1,
    start_time: "02:00",
    end_time: "03:00",
    timezone: "Europe/Berlin",
};
const page = (id: number, slug: string, monitorId: number) => ({
    status_page: { id, slug, title: slug.toUpperCase() },
    group: { id, name: "Web", status_page_id: id, weight: 1 },
    monitor_group: { id, monitor_id: monitorId, group_id: id, weight: 1 },
});

describe("a maintenance window that was not public", () => {
    const [a, b] = [page(1, "a", 1), page(2, "b", 1)];
    const file = (shownOn: number[]) => ({
        monitor: [site(1), site(2)],
        status_page: [a.status_page, b.status_page],
        group: [a.group, b.group],
        monitor_group: [a.monitor_group, b.monitor_group],
        maintenance: [
            { ...WINDOW, id: 1 },
            { ...WINDOW, id: 2, title: "Not on a page" },
        ],
        monitor_maintenance: [
            { id: 1, maintenance_id: 1, monitor_id: 1 },
            { id: 2, maintenance_id: 2, monitor_id: 2 },
        ],
        maintenance_status_page: [
            { id: 9, maintenance_id: 99, status_page_id: 99 },
            ...shownOn.map((status_page_id, id) => ({ id, maintenance_id: 1, status_page_id })),
        ],
    });

    it("is left out when a page would show it that did not show it before", async () => {
        const plan = await readDb(file([1]));
        expect(plan.maintenance.map((w) => w.title)).toEqual(["Not on a page"]);
        expect(left(plan)).toEqual([
            "window:Firewall change:it would show on the status page B, where it was not public",
        ]);
    });

    it("comes along when every page with its monitors showed it", async () => {
        const plan = await readDb(file([1, 2]));
        expect(plan.maintenance).toHaveLength(2);
        expect(plan.skipped).toEqual([]);
    });
});

describe("a kuma.db copied while Uptime Kuma runs", () => {
    it("is read without its second file, and says that the newest changes may be missing", () => {
        const dir = mkdtempSync(join(tmpdir(), "kuma-wal-"));
        const db = new Database(join(dir, "kuma.db"));
        db.run("PRAGMA journal_mode = WAL");
        db.run("CREATE TABLE monitor (id, name, type, url)");
        db.run("INSERT INTO monitor VALUES (1, 'Old', 'http', 'https://old.example.com')");
        db.run("PRAGMA wal_checkpoint(TRUNCATE)");
        db.run("INSERT INTO monitor VALUES (2, 'New', 'http', 'https://new.example.com')");
        copyFileSync(join(dir, "kuma.db"), join(dir, "copy.db"));
        const plan = parseKumaDb(readFileSync(join(dir, "copy.db")));
        db.close();
        rmSync(dir, { recursive: true, force: true });
        const note =
            "If Uptime Kuma was running when you copied this, the newest changes may be missing. Stop it and copy the file again.";
        expect(plan.monitors.map((m) => m.spec.name)).toEqual(["Old"]);
        expect(plan.warnings).toContain(note);
        expect(parseKumaDb(dbOf({ monitor: [site(1)] })).warnings).not.toContain(note);
    });
});

describe("what creating would refuse", () => {
    it("is left out of the plan, with a reason", async () => {
        const long = `https://x.example.com/${"a".repeat(2048)}`;
        const codes = Array.from({ length: 30 }, (_, i) => String(200 + i));
        const once = { ...WINDOW, strategy: "single", timezone: "UTC" };
        const plan = await readDb({
            monitor: [
                site(1, { name: "Codes", accepted_statuscodes_json: JSON.stringify(codes) }),
                site(2, { name: "Long", url: long }),
                { id: 3, name: "No port", type: "port", hostname: "db.example.com" },
                { id: 4, name: "No host", type: "port", port: 5432 },
                site(5, { name: "Not a URL", url: "https://me:SECRET pw@/" }),
                site(6, { name: "Private", url: "http://10.0.0.5/" }),
                site(7),
            ],
            maintenance: [
                {
                    ...WINDOW,
                    id: 1,
                    title: "Day 45",
                    strategy: "recurring-day-of-month",
                    days_of_month: "[45]",
                },
                {
                    ...once,
                    id: 2,
                    title: "Backwards",
                    start_date: "2027-01-02 10:00:00",
                    end_date: "2027-01-01 10:00:00",
                },
                { ...WINDOW, id: 3, title: "Of nothing" },
                { ...WINDOW, id: 4, title: "Fine" },
            ],
            monitor_maintenance: [7, 7, 3, 7].map((monitor_id, i) => ({
                id: i,
                maintenance_id: i + 1,
                monitor_id,
            })),
        });
        expect(plan.monitors.map((m) => m.spec.name)).toEqual(["Site 7"]);
        expect(plan.maintenance.map((w) => w.title)).toEqual(["Fine"]);
        expect(plan.skipped.map((s) => s.name).sort()).toEqual(
            [
                "Backwards",
                "Codes",
                "Day 45",
                "Long",
                "No host",
                "No port",
                "Not a URL",
                "Of nothing",
                "Private",
            ].sort(),
        );
        expect(JSON.stringify(plan.skipped)).not.toContain("SECRET");
    });
});

describe("the preview", () => {
    it("shows no login of an address", async () => {
        const plan = await readDb({
            monitor: [site(1, { url: "https://me:SECRET@s.example.com/path?key=SECRET#SECRET" })],
        });
        const [shown] = previewOf(plan).monitors;
        expect(shown!.target).toBe("https://s.example.com/path");
    });

    it("counts entries with the same name in a warning", async () => {
        const plan = await readDb({
            monitor: [1, 2, 3].map((id) =>
                site(id, { name: id < 3 ? "API" : "Web", auth_method: "ntlm", proxy_id: 1 }),
            ),
        });
        expect(plan.warnings.join("\n")).toContain("directly: 2 × API, Web");
    });

    it("names a weekday that cannot be read", async () => {
        const plan = await readDb({
            monitor: [site(1)],
            maintenance: [
                { ...WINDOW, id: 1, strategy: "recurring-weekday", weekdays: '[1, "x", 9]' },
            ],
            monitor_maintenance: [{ id: 1, maintenance_id: 1, monitor_id: 1 }],
        });
        expect(plan.maintenance[0]!.weekdays).toEqual([1]);
        expect(plan.warnings.join("\n")).toContain("could not be read and was left out: Firewall");
    });

    it("names every setting of a Gatus file, also of one with only suites", async () => {
        const read = (text: string) => parseImport({ source: "gatus", text }, net);
        const plan = await read(`
concurrency: 5
debug: true
disable-monitoring-lock: true
skip-invalid-config-update: true
endpoints: [{ name: a, url: "https://a.example.com" }]
`);
        expect(plan.warnings.join("\n")).toContain(
            "concurrency, debug, disable-monitoring-lock, skip-invalid-config-update",
        );
        expect(left(await read("suites: [{ name: flow }]"))).toEqual([
            "monitor:flow:suites are not supported",
        ]);
    });

    it("does not compare an answer with a value that had to be cut", async () => {
        const plan = await readDb({
            monitor: [
                site(1, { type: "keyword", keyword: "x".repeat(201), invert_keyword: 1 }),
                site(2, { type: "json-query", json_path: "a", expected_value: "x".repeat(501) }),
            ],
        });
        expect(plan.monitors.map((m) => m.spec.keyword ?? m.spec.jsonPath)).toEqual([
            undefined,
            undefined,
        ]);
        expect(plan.warnings.join("\n")).toContain("Site 1 (too long), Site 2 (too long)");
    });

    it("Gatus: reads host names without the last dot, and no status from conditions it cannot read", async () => {
        const text = `
endpoints:
  - { name: ns, url: "1.1.1.1", dns: { query-name: a.com, query-type: NS }, conditions: ["[BODY] == pat(*.iana.net.)"] }
  - { name: text, url: "https://a.example.com", conditions: "[STATUS] == 200" }
  - { name: absent, url: "https://a.example.com", conditions: ["[BODY].error != x"] }
  - { name: v6, url: "[2606:4700:4700::1111]:53", dns: { query-name: a.com, query-type: A } }
  - { name: whole, url: "\${API}" }
`;
        const plan = await parseImport({ source: "gatus", text }, net);
        const [ns, broken, , v6] = plan.monitors;
        expect(v6!.spec.dnsServer).toBe("2606:4700:4700::1111");
        expect(plan.warnings.join("\n")).toMatch(/Check these: .*absent \(\[BODY\]\.error\)/);
        expect(plan.warnings.join("\n")).toMatch(/placeholder.*: whole/);
        expect(ns!.spec.keyword).toBe(".iana.net");
        expect(broken!.spec.acceptedStatus).toBeUndefined();
    });

    it("Checkmate: names a page without monitors, and does not use an ntfy password as a token", async () => {
        const plan = parseCheckmate({
            monitors: [{ id: "1", name: "Box", type: "docker" }],
            notifications: [
                {
                    id: "n",
                    notificationName: "Push",
                    type: "ntfy",
                    topic: "ops",
                    ntfyAuthType: "basic",
                    ntfyUsername: "me",
                    accessToken: "SECRET",
                },
            ],
            statusPages: [{ companyName: "Acme", url: "acme", monitors: ["1"] }],
        });
        expect(plan.channels[0]!.config.token).toBeUndefined();
        expect(plan.warnings.join("\n")).toContain("copied: Push (user name and password)");
        expect(left(plan)).toContain("page:Acme:none of its monitors can be imported");
        expect(plan.statusPages).toEqual([]);
    });
});

describeDatabase("a second import", () => {
    it("keeps a window off a new page when two entries of the file become one monitor", async () => {
        const x = await open({ maxConnections: 1 });
        const ann = await x.signUp();
        const preview = async (tables: Record<string, Row[]>) => {
            const form = new FormData();
            form.append("source", "uptime-kuma");
            form.append("file", new File([dbOf(tables) as BlobPart], "kuma.db"));
            const response = await x.app.handle(
                new Request("http://localhost/api/uptime/import-preview", {
                    method: "POST",
                    headers: { cookie: ann.cookie, origin: "http://localhost:5179" },
                    body: form,
                }),
            );
            return (await response.json()) as any;
        };
        const twins = [site(1), site(2, { url: "https://s1.example.com/" })];
        const { token } = await preview({ monitor: twins });
        await ann.call("/api/uptime/import-apply", { token });
        const p = page(1, "a", 1);
        const again = await preview({
            monitor: twins,
            status_page: [p.status_page],
            group: [p.group],
            monitor_group: [p.monitor_group],
            maintenance: [{ ...WINDOW, id: 1 }],
            monitor_maintenance: [{ id: 1, maintenance_id: 1, monitor_id: 2 }],
        });
        expect(again.windows).toEqual([]);
        expect(again.skipped).toMatchObject([{ kind: "window", name: "Firewall change" }]);
    });

    it("says before it runs what is there, what is new and what is made again, and publishes no window", async () => {
        const x = await open({ maxConnections: 1 });
        const ann = await x.signUp();
        const importFile = async (tables: Record<string, Row[]>) => {
            const form = new FormData();
            form.append("source", "uptime-kuma");
            form.append("file", new File([dbOf(tables) as BlobPart], "kuma.db"));
            const response = await x.app.handle(
                new Request("http://localhost/api/uptime/import-preview", {
                    method: "POST",
                    headers: { cookie: ann.cookie, origin: "http://localhost:5179" },
                    body: form,
                }),
            );
            const preview = (await response.json()) as any;
            const report = await ann.call("/api/uptime/import-apply", { token: preview.token });
            return { preview, report };
        };
        const p = page(1, "a", 1);
        const push = { id: 5, name: "Job", type: "push", active: 1 };
        // Its channel cannot be imported. That is no news for a monitor that is kept.
        const phone = {
            notification: [{ id: 1, name: "Phone", config: '{"type":"signal"}' }],
            monitor_notification: [{ id: 1, monitor_id: 1, notification_id: 1 }],
        };
        const tables = {
            ...phone,
            monitor: [site(1), push],
            status_page: [p.status_page],
            group: [p.group],
            monitor_group: [p.monitor_group],
        };
        const first = await importFile(tables);
        expect(first.report.errors).toEqual([]);
        expect(first.preview.warnings.join()).not.toContain("already there");

        const { preview, report } = await importFile({
            ...phone,
            monitor: [site(1), site(2), push],
            maintenance: [{ ...WINDOW, id: 1 }],
            monitor_maintenance: [{ id: 1, maintenance_id: 1, monitor_id: 1 }],
        });
        expect(preview.warnings[0]).toBe(
            "1 of these monitors is already there and is kept. New: Site 2, Job. Push monitors, status pages and maintenance windows are always created again, so delete the copies you do not need.",
        );
        expect(first.preview.warnings.join()).toContain("alert nobody");
        expect(preview.warnings.join()).not.toContain("alert nobody");
        expect(preview.skipped.filter((s: any) => s.kind !== "channel")).toEqual([
            {
                kind: "window",
                name: "Firewall change",
                reason: "it would show on the status page A, where it was not public",
            },
        ]);
        expect(report.created).toEqual({ monitors: 2, channels: 0, pages: 0, windows: 0 });
        expect(await x.rows(maintenance)).toEqual([]);
        expect(await x.rows(monitors)).toHaveLength(4);
        expect(await x.rows(statusPages)).toHaveLength(1);
    });
});
