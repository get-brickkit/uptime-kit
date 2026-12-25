import { expect, it } from "bun:test";
import { parseCheckmate } from "../src/import-checkmate";
import { parseGatusConfig } from "../src/import-gatus";
import { parseKumaBackup, parseKumaDb } from "../src/import-kuma";
import { dbOf } from "./helpers";

const LONG = "x".repeat(600);
const web = (id: number, name: string, more: Record<string, unknown> = {}) => ({
    id,
    name,
    type: "http",
    url: `http://s${id}.example.com/`,
    active: 1,
    ...more,
});
const note = (id: number, name: string, config: Record<string, unknown>, is_default = 0) => ({
    id,
    name,
    is_default,
    config: JSON.stringify(config),
});
const HOOK = "https://hooks.example.com/SECRET";
const headers = (n: number) =>
    JSON.stringify(Object.fromEntries(Array.from({ length: n }, (_, i) => [`X-${i}`, "SECRET"])));

const kuma = () =>
    parseKumaDb(
        dbOf({
            monitor: [
                { id: 1, name: "Outer", type: "group", active: 1, description: "text" },
                { id: 2, name: "Inner", type: "group", active: 1, parent: 1 },
                web(3, "mtls", { auth_method: "mtls", tls_key: "SECRET", parent: 2 }),
                web(4, "proxied", { proxy_id: 1 }),
                web(5, "cache", { cache_bust: 1 }),
                web(6, "redirects", { maxredirects: 3 }),
                web(7, "saves", { save_response: 1 }),
                web(8, "family", { ip_family: "ipv6" }),
                web(9, "domain", { domain_expiry_notification: 1 }),
                web(10, "certificate", { url: "https://s.example.com", expiry_notification: 1 }),
                web(11, "method", { method: "OPTIONS" }),
                web(12, "encoding", { body: "a", http_body_encoding: "odd" }),
                web(13, "headers", { headers: "{SECRET" }),
                web(14, "header name", { headers: '{"Bad Name": "SECRET"}' }),
                web(15, "many headers", { headers: headers(21) }),
                web(16, "codes", { accepted_statuscodes_json: "[" }),
                web(17, "code", { accepted_statuscodes_json: '["200", "999"]' }),
                web(18, "long", { description: LONG }),
                web(19, "limits", { interval: 5 }),
                web(20, "tag"),
                web(21, "tags"),
                {
                    ...web(22, "expression"),
                    type: "json-query",
                    json_path: "$count(a)",
                    json_path_operator: ">=",
                    expected_value: "SECRET",
                    retry_only_on_status_code_failure: 1,
                },
                {
                    id: 23,
                    name: "dns name",
                    type: "dns",
                    hostname: "example.com",
                    dns_resolve_server: "ns.example.com",
                    port: 5353,
                    conditions: '["SECRET"]',
                },
                {
                    id: 24,
                    name: "dns list",
                    type: "dns",
                    hostname: "example.com",
                    dns_resolve_server: "1.1.1.1, 8.8.8.8",
                },
                { id: 25, name: "ping", type: "ping", hostname: "a.example.com", packet_size: 9 },
                { id: 26, name: "job", type: "push", upside_down: 1 },
                {
                    id: 27,
                    name: "socket",
                    type: "websocket-upgrade",
                    url: "wss://a.example.com",
                    headers: '{"X": "SECRET"}',
                    ws_subprotocol: "SECRET",
                },
            ],
            tag: [
                { id: 1, name: null },
                { id: 2, name: "a" },
                { id: 3, name: "unused" },
            ],
            monitor_tag: [
                { monitor_id: 20, tag_id: 1 },
                ...Array.from({ length: 11 }, () => ({ monitor_id: 21, tag_id: 2 })),
            ],
            notification: [
                note(1, "Chat", { type: "slack", slackwebhookURL: HOOK, slackusername: "SECRET" }),
                note(2, "Mail", { type: "smtp", smtpTo: "a@x.co, b@x.co" }, 1),
                note(3, "Hook", {
                    type: "webhook",
                    webhookURL: HOOK,
                    webhookAdditionalHeaders: "{SECRET",
                }),
                note(4, "Pager", { type: "PagerDuty", pagerdutyIntegrationKey: "SECRET" }),
            ],
            monitor_notification: [{ monitor_id: 1, notification_id: 1 }],
            proxy: [{ id: 1, host: "proxy.example.com", port: 3128, password: "SECRET" }],
            docker_host: [{ id: 1, name: "Docker" }],
            status_page: [
                {
                    id: 1,
                    slug: "Bad Slug",
                    title: "Acme",
                    icon: "/upload/logo.png",
                    password: "SECRET",
                    show_tags: 1,
                },
            ],
            status_page_cname: [
                { id: 1, status_page_id: 1, domain: "a.example.com" },
                { id: 2, status_page_id: 1, domain: "b.example.com" },
            ],
            group: [
                { id: 1, name: "Web", status_page_id: 1, weight: 1, public: 1 },
                { id: 2, name: "Empty", status_page_id: 1, weight: 2, public: 1 },
                { id: 3, name: "Hidden", status_page_id: 1, weight: 3, public: 0 },
            ],
            monitor_group: [
                { id: 1, monitor_id: 4, group_id: 1, weight: 1, send_url: 1 },
                { id: 2, monitor_id: 1, group_id: 1, weight: 2 },
            ],
            incident: [{ id: 1, title: "Outage", status_page_id: 1 }],
            maintenance: [
                {
                    id: 1,
                    title: "Month",
                    description: "text",
                    active: 1,
                    strategy: "recurring-day-of-month",
                    days_of_month: '[31, 45, "lastDay1"]',
                    start_time: "01:00",
                    end_time: "02:00",
                },
            ],
            monitor_maintenance: [{ id: 1, maintenance_id: 1, monitor_id: 4 }],
        }),
    );

const gatus = () =>
    parseGatusConfig(`
debug: true
alerting:
  slack: { webhook-url: "${HOOK}", title: SECRET, overrides: [{ group: core, webhook-url: SECRET }] }
  email: { to: "a@x.co,b@x.co" }
  discord: { webhook-url: "\${HOOK}" }
  twilio: { sid: SECRET }
maintenance: { start: "1am", duration: long, every: [Someday] }
external-endpoints: [{ name: job, token: SECRET }]
endpoints:
  - { name: off, url: "https://a.example.com", enabled: false }
  - { name: placeholder, url: "https://\${HOST}.example.com" }
  - { name: interval, url: "https://a.example.com", interval: often }
  - { name: client, url: "https://a.example.com", client: { oauth2: { client-secret: SECRET } } }
  - { name: graphql, url: "https://a.example.com", graphql: true, method: OPTIONS }
  - { name: windows, url: "https://a.example.com", maintenance-windows: [{ start: "01:00" }] }
  - { name: labels, url: "https://a.example.com", extra-labels: { a: b }, ui: { hide-url: true } }
  - { name: tcp, url: "tcp://a.example.com:1", body: SECRET }
  - { name: dns, url: "ns.example.com", dns: { query-name: example.com, query-type: A } }
  - { name: port, url: "1.1.1.1:5353", dns: { query-name: example.com, query-type: A } }
  - { name: conditions, url: "https://a.example.com", conditions: SECRET }
  - { name: dropped, url: "https://a.example.com", conditions: ["len([BODY].a) > 1"] }
  - { name: near, url: "https://a.example.com", conditions: ["[BODY] == SECRET"] }
  - { name: alerts, url: "https://a.example.com", alerts: SECRET }
  - name: alerting
    url: "https://a.example.com"
    alerts:
      - { type: slack, description: SECRET, minimum-reminder-interval: 1h, success-threshold: 5 }
      - { type: email }
      - { type: discord }
      - { type: missing }
      - { type: slack, enabled: false }
`);

const checkmate = () =>
    parseCheckmate({
        notifications: [
            {
                id: "1",
                notificationName: "Push",
                type: "ntfy",
                topic: "a",
                ntfyUsername: "me",
                accessToken: "SECRET",
            },
        ],
        monitors: [
            {
                id: "1",
                name: "web",
                type: "http",
                url: "https://a.example.com",
                proxyId: "p",
                geoCheckEnabled: true,
                statusWindowSize: 9,
                secretSet: true,
                headerKeys: ["X-Key"],
                groupId: "66a000000000000000000001",
                tags: ["66a000000000000000000001"],
                customUpCodes: [999],
                useAdvancedMatching: true,
                matchMethod: "equal",
                expectedValue: "SECRET",
            },
            {
                id: "2",
                name: "regex",
                type: "http",
                url: "https://b.example.com",
                useAdvancedMatching: true,
                matchMethod: "regex",
                expectedValue: "SECRET",
            },
            {
                id: "3",
                name: "dns",
                type: "dns",
                url: "example.com",
                dnsServer: "ns.example.com",
                tags: Array.from({ length: 11 }, (_, i) => `t${i}`),
            },
            { id: "4", name: "beat", type: "heartbeat" },
        ],
        statusPages: [
            { companyName: "Acme", url: "acme", monitors: ["1"], logo: {}, showCharts: false },
        ],
    });

const EXPECTED = {
    kuma: [
        "This database has no heartbeats from the last 90 days, so no history was carried over.",
        "Tags that no monitor uses were not copied: unused",
        "Channel settings that were not copied: Chat (bot name)",
        "Email alerts keep only the recipient: Wakebird sends mail from its own server, so the SMTP settings were not copied: Mail",
        "An email channel has one address, so only the first recipient gets alerts. Add a channel for each of the others: Mail",
        "Wakebird has no channels that are on for every new monitor. Choose them when you add one: Mail",
        "Webhooks get Wakebird's own JSON, not Uptime Kuma's. Change what receives them, or set a body template: Hook",
        "The extra headers could not be read and were left out: Hook",
        "Wakebird resolves the PagerDuty incident when the monitor recovers: Pager",
        "The sign-in was not copied, so these monitors may report a refused request as down: mtls (a client certificate (mTLS))",
        "These monitors used a proxy. Wakebird connects to them directly: proxied",
        "Uptime Kuma added a random value to the address to get past caches. Wakebird does not: cache",
        "The limit on redirects was not copied. Wakebird follows up to 5: redirects",
        "Wakebird does not save responses: saves",
        "The choice between IPv4 and IPv6 was not copied: family",
        "Wakebird does not watch when a domain expires: domain",
        "Certificate expiry alerts come from a monitor of their own. Add a certificate monitor for each host: certificate",
        "The request method is not supported. GET is used: method",
        "The encoding of the request body was not copied: encoding",
        "The request headers could not be read and were left out: headers",
        "A header with a name Wakebird cannot send was dropped: header name",
        "Only the first 20 headers were kept: many headers",
        "The accepted status codes could not be read. 200-299 is used: codes",
        "An accepted status code that is not one was dropped: code",
        "Longer than Wakebird allows, so the end was cut off: long (description)",
        "Outside Wakebird's limits, so the nearest allowed value is used: limits (seconds between checks: 5 became 20)",
        "A tag could not be read and was left out: tag",
        "Only the first 10 tags were kept: tags",
        "The JSON query is an expression, and Wakebird reads a plain path such as data.items[0].status. Check these: expression",
        "The comparison of a JSON value is not supported, so a near one is used: expression (>= became ==)",
        "Retries happen after every failure, not only after a bad status code: expression",
        "The resolver has a name and not an IP address. Wakebird asks its own resolver: dns name",
        "Resolvers are asked on port 53, not on their own port: dns name",
        "Conditions on DNS records were not copied. Any answer counts as up, unless you set a keyword: dns name",
        "Only one resolver was kept: dns list",
        "The packet size and the number of packets of a ping were not copied: ping",
        "Push monitors get new push URLs. Point each job at its new address after the import: job",
        "Push monitors cannot be upside down in Wakebird: job",
        "WebSocket settings that were not copied: socket (headers, subprotocol)",
        "A group sends no alerts of its own in Wakebird, only its monitors do: Outer",
        "The description and tags of a group were not copied: Outer",
        "Wakebird has no groups inside groups. Each monitor keeps the nearest one: Inner (was in Outer)",
        "Wakebird has no proxies, so these were not copied: proxy.example.com:3128",
        "Docker hosts and remote browsers were not copied: Docker",
        "The address of the status page had to change: Acme",
        "A status page has one domain. These were left out: Acme (b.example.com)",
        "The logo was not copied. Set its address on the status page: Acme",
        "The password was not copied, so the page is open to anyone: Acme",
        "Status page settings that were not copied: Acme (showing tags)",
        "Incidents posted on a status page were not copied: Acme (1)",
        "Links from a status page to its monitors were not copied: Acme (proxied)",
        "A group of monitors cannot be one line on a status page. Add its monitors yourself: Acme (Outer)",
        "Groups with no imported monitor were left off the page: Acme (Empty)",
        "Groups that are not public were left off the page: Acme (Hidden)",
        "A day could not be read and was left out: Month",
        "Maintenance on the last day of the month was not copied, only on the numbered days: Month",
        "In a month without the day, maintenance runs on its last day. Uptime Kuma skips that month: Month",
        "The time zone of the server is not in the file, or is not a known one, so the times were read as UTC. Check these windows: Month",
        "The description of a maintenance window was not copied: Month",
        "A kuma.db also holds things that never come along: single heartbeats, history older than 90 days, the Uptime Kuma login and its two-factor sign-in, API keys and general settings.",
    ],
    backup: [
        "The list of notifications could not be read, so these alert nobody: alerts",
        "A backup JSON holds no status pages, maintenance or history. Upload data/kuma.db to bring those too.",
    ],
    gatus: [
        "Disabled in Gatus, so these are imported paused: off",
        "Monitors with a ${...} placeholder, which Gatus filled from the environment. Put in the real value yourself, or add the monitor if it is left out: placeholder",
        "The interval could not be read, so a usual one is used: interval (60 seconds)",
        "Client settings that were not copied: client (oauth2)",
        "The request method is not supported. GET is used: graphql",
        "GraphQL requests were not wrapped. Put the query in a JSON body yourself: graphql",
        "Maintenance windows of a single endpoint were not copied: windows",
        "Labels for metrics were not copied: labels",
        "Display settings of an endpoint were not copied: labels",
        "A body and headers are only sent to websites: tcp",
        "The resolver has a name and not an IP address. Wakebird asks its own resolver: dns",
        "Resolvers are asked on port 53, not on their own port: port",
        "The conditions could not be read: conditions",
        "Conditions that Wakebird cannot check were dropped: dropped (len([BODY].a))",
        "Conditions were replaced with a near one. Check these: near ([BODY])",
        "The alerts could not be read: alerts",
        "Alert settings that were not copied: slack (title)",
        "Some groups sent their alerts elsewhere (overrides). In Wakebird they all go to the main address: slack (core)",
        "Alert texts were not copied: alerting",
        "Reminders were not copied. Set them on the monitor: alerting",
        "Wakebird reports a recovery after the first good check: alerting",
        "An email channel has one address, so only the first recipient gets alerts. Add a channel for each of the others: email",
        "Alerts with a ${...} placeholder, which Gatus filled from the environment. Put in the real value yourself, or add the channel if it is left out: discord",
        "These alert through a provider that is not set up under alerting: alerting (missing)",
        "Alerts that are switched off were left out: alerting (slack)",
        "Gatus waits for no heartbeat here, and a push monitor always does. These are paused: set how often the job reports, then resume them: job",
        "External endpoints became push monitors with new addresses. Point each job at its new push URL: job",
        "Alert providers that no endpoint uses were left out: twilio",
        "Settings of the Gatus server that were not copied: debug",
        "The duration of the maintenance could not be read. One hour is used: Maintenance",
        "Maintenance has a day or a start time that could not be read: Maintenance",
    ],
    checkmate: [
        "Channel settings that were not copied: Push (user name and password)",
        "An accepted status code that is not one was dropped: web",
        'Matching the whole response became "contains". Check these: web',
        "Checkmate does not give the name of the group, so it was left out: web",
        "Checkmate does not give the names of tags, so they were left out: web",
        "These monitors used a proxy. Wakebird connects to them directly: web",
        "Checks from other places were not copied. Add locations in Wakebird: web",
        "Checkmate waited for a share of failed checks. Set retries on these monitors instead: web",
        "The sign-in token is not in what Checkmate gave, so add an Authorization header: web",
        "The request headers are not in what Checkmate gave, so add them again: web",
        "The expected value cannot be used in Wakebird, so the answer is not compared: regex (a regular expression)",
        "The resolver has a name and not an IP address. Wakebird asks its own resolver: dns",
        "Only the first 10 tags were kept: dns",
        "Heartbeat monitors get new push URLs. Point each job at its new address after the import: beat",
        "The logo was not copied. Set its address on the status page: Acme",
        "Status page settings that were not copied: Acme (hiding charts)",
    ],
    damaged: [
        "This database has no heartbeats from the last 90 days, so no history was carried over.",
        "Parts of the database could not be read and were left out: group",
        "A kuma.db also holds things that never come along: single heartbeats, history older than 90 days, the Uptime Kuma login and its two-factor sign-in, API keys and general settings.",
    ],
};

/** Every kind of loss, with the one entry that has it. A loss that is no longer named is missing from this table. */
it("names every kind of loss, and no value that could be a secret", () => {
    const list = parseKumaBackup({
        monitorList: [web(1, "alerts", { notificationIDList: "SECRET" })],
    });
    // A table without the columns that are read is one that cannot be read.
    const damaged = parseKumaDb(dbOf({ monitor: [web(1, "a")], group: [{ id: 1 }] }));
    const all = {
        kuma: kuma(),
        backup: list,
        gatus: gatus(),
        checkmate: checkmate(),
        damaged,
    };
    const warnings = Object.fromEntries(Object.entries(all).map(([k, p]) => [k, p.warnings]));
    expect(warnings).toEqual(EXPECTED);
    expect(JSON.stringify(Object.values(all).map((p) => [p.warnings, p.skipped]))).not.toContain(
        "SECRET",
    );
});
