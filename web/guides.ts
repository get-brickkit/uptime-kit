import { CHANNEL_KINDS } from "./shared/channel-kinds";

export type Support = "yes" | "partly" | "no";

export interface Guide {
    slug: string;
    name: string;
    summary: string;
    why: readonly string[];
    mapping: readonly (readonly [theirs: string, ours: string, support: Support])[];
    exporting: readonly { title: string; steps: readonly string[]; code?: string }[];
    importing: readonly string[];
    carries: readonly string[];
    leaves: readonly string[];
    mcp: string;
}

const CUSTOM_DOMAIN =
    "Point your status page's own address here: add the TXT record the import report shows (it is also on the status page's settings), add a CNAME from the address (such as status.example.com) to this server's host name, then press Verify on the page. Until it is verified the page is served at `/status/<slug>`.";

const COMMON_STEPS = (tool: string, upload: string): string[] => [
    "Sign in to Wakebird and press Import on the Monitors page.",
    `Choose ${tool}, ${upload}, and press Read the file.`,
    "Check the preview: what will be created, what is left out and why, and the warnings. Nothing is created yet.",
    "Press Import now. Only owners and admins can. The report lists what was created, what already existed, and anything that failed.",
    "Choose Send test on each channel, under Notifications, to make sure alerts reach you, then switch your old tool off.",
];

export const GUIDES: readonly Guide[] = [
    {
        slug: "uptime-kuma",
        name: "Uptime Kuma",
        summary:
            "Bring your monitors, alert channels, status pages, maintenance and 90 days of history from a backup or kuma.db.",
        why: [
            "Checks from several places: a monitor is down only when most of its locations fail, or any or all if you choose so, and the alert says where.",
            "Accounts and teams: owners, admins and members, passkeys, and API keys for scripts.",
            "An MCP endpoint, so an agent can set up monitors, move you over from your old tool and write status updates.",
        ],
        mapping: [
            [
                "HTTP(s)",
                "HTTP monitor: method, headers, body, accepted status codes, redirects",
                "yes",
            ],
            [
                "HTTP(s) - keyword",
                "HTTP monitor with a keyword that must (or must not) be in the body",
                "yes",
            ],
            ["HTTP(s) - json query", "HTTP monitor with a JSON path and a comparison", "yes"],
            ["TCP port", "TCP monitor", "yes"],
            ["Ping", "Ping monitor", "yes"],
            ["DNS", "DNS monitor for A, AAAA, CNAME, MX, TXT and NS", "partly"],
            ["Push", "Push monitor, with a new push URL", "yes"],
            ["WebSocket upgrade", "WebSocket monitor", "yes"],
            ["Group", "A group name on each monitor", "partly"],
            ["Tags", "Tags, up to 10 a monitor", "yes"],
            [
                "Retries, retry interval, resend",
                "Retries, retry interval and reminders in minutes",
                "yes",
            ],
            ["Upside down mode", "Upside down", "yes"],
            ["Certificate expiry notification", "A certificate monitor, made separately", "partly"],
            [
                "Notifications: Discord, Slack, webhook, Telegram, email, Teams, PagerDuty, Pushover, ntfy, Gotify, Google Chat, Matrix, Mattermost, Rocket.Chat, Opsgenie",
                `The same kinds, out of ${CHANNEL_KINDS.length} in all`,
                "yes",
            ],
            [
                "Apprise",
                "An Apprise channel when the URL is apprise:// or apprises://, otherwise added by hand",
                "partly",
            ],
            [
                "The other notification providers",
                "Added by hand as Apprise URLs, if you run an Apprise API server",
                "partly",
            ],
            ["Status pages with groups, theme, footer, CSS and domain", "Status pages", "yes"],
            ["Maintenance: manual, one time, daily, weekly, monthly", "Maintenance windows", "yes"],
            ["Maintenance: cron and every N days", "Not available", "no"],
            [
                "Docker, Steam and GameDig, MQTT, SQL and NoSQL databases, RADIUS, gRPC, Kafka, RabbitMQ, SMTP, SNMP, Tailscale",
                "Not available",
                "no",
            ],
            ["Real browser monitor, proxies, hardware agents", "Not available", "no"],
            ["Sign-in: basic and bearer token", "An Authorization header", "yes"],
            ["Sign-in: client certificate (mTLS), OAuth2, NTLM", "Not available", "no"],
            ["Heartbeat history", "90 days of daily uptime (kuma.db only)", "partly"],
        ],
        exporting: [
            {
                title: "Uptime Kuma 1.x: a backup file",
                steps: [
                    "Open Settings, then Backup, then Export.",
                    "Save the JSON file. It holds monitors and notifications. For status pages, maintenance and history use the database below.",
                ],
            },
            {
                title: "Uptime Kuma 1.x or 2.x: the database",
                steps: [
                    "Stop the container first. While it runs, the newest changes are in a second file, so a copy of kuma.db misses them.",
                    "Copy data/kuma.db out of it. Version 2 has no backup export, so this is the way there.",
                ],
                code: "docker stop uptime-kuma\ndocker cp uptime-kuma:/app/data/kuma.db .\ndocker start uptime-kuma",
            },
        ],
        importing: COMMON_STEPS(
            "Uptime Kuma",
            "upload the backup JSON (up to 5 MB) or kuma.db (up to 50 MB)",
        ),
        carries: [
            "Monitors of the supported types, with intervals, retries, status codes, keywords, JSON queries, headers, tags and groups.",
            "Notification channels with their settings, linked to the monitors that used them.",
            "From kuma.db: status pages (groups, theme, footer, CSS, custom domain), maintenance windows, and the last 90 days of uptime as daily figures, so the uptime bars are not empty.",
            "Paused monitors stay paused.",
        ],
        leaves: [
            "Unsupported monitor and notification types are listed in the preview with the reason.",
            "Individual heartbeats, response time history and past incidents. Daily uptime carries over, per-check detail does not.",
            "Sign-in with a client certificate, OAuth2 or NTLM, and proxies. The monitor is imported without them, so it may report down until you change it.",
            "Email settings: Wakebird sends mail from its own server, so only the first recipient is kept.",
            "Custom message texts and webhook bodies, status page logos, certificate alerts (add a certificate monitor).",
            "Status pages that are not published: anyone could open them in Wakebird.",
            "A maintenance window that Uptime Kuma does not show on a status page, when Wakebird would: it shows a window on every page with one of its monitors.",
            "The Uptime Kuma login, its API keys and its general settings.",
            "The preview names each monitor, channel and page that loses something.",
            "Checks run at most every 20 seconds: faster monitors are slowed to that.",
        ],
        mcp: 'Ask your agent: "import my Uptime Kuma backup". It reads the JSON, shows a dry run first, then imports. A kuma.db is too large for a message: use the Import page.',
    },
    {
        slug: "gatus",
        name: "Gatus",
        summary:
            "Turn your config.yaml into monitors, alert channels and a maintenance window, with the conditions mapped to options.",
        why: [
            "No YAML to edit and redeploy for every change: monitors, alerts and status pages are edited in a page or by an agent.",
            "Alert channels and status pages live next to the monitors, and the history is kept.",
            "You can keep your config in git too: Wakebird has an API and an MCP endpoint, so a script can apply it.",
        ],
        mapping: [
            ["http:// and https:// endpoints", "HTTP monitor", "yes"],
            ["tcp://", "TCP monitor", "yes"],
            ["icmp://", "Ping monitor", "yes"],
            ["dns: query-name and query-type", "DNS monitor, with the resolver", "yes"],
            ["ws:// and wss://", "WebSocket monitor", "yes"],
            ["tls://", "Certificate monitor", "yes"],
            ["external-endpoints", "Push monitors, with new push URLs", "yes"],
            ["[STATUS] == 200, any(...), < 300", "Accepted status codes", "yes"],
            ["[RESPONSE_TIME] < 300", "Down when slower than", "yes"],
            ["[BODY].path == value", "JSON path and comparison", "yes"],
            [
                "[BODY] == pat(*text*)",
                "Keyword that must (or, with !=, must not) be present",
                "yes",
            ],
            [
                "[CERTIFICATE_EXPIRATION] > 240h",
                "A separate certificate monitor with a warning in days",
                "partly",
            ],
            ["[CONNECTED] == true, [DNS_RCODE] == NOERROR", "Implied by the monitor type", "yes"],
            [
                "client: timeout, insecure, ignore-redirect",
                "Timeout, accept invalid certificate, do not follow redirects",
                "yes",
            ],
            ["group", "Group", "yes"],
            [
                "alerts: failure-threshold, send-on-resolved",
                "Retries, and the channel's recovery notice",
                "yes",
            ],
            [
                "alerting providers: Slack, Discord, Teams, email, Telegram, PagerDuty, Pushover, ntfy, Gotify, custom, Google Chat, Matrix, Mattermost, Opsgenie",
                "Channels of the same kinds",
                "yes",
            ],
            ["Other alerting providers", "Not available", "no"],
            [
                "maintenance: start, duration, every",
                "A daily or weekly maintenance window over every monitor",
                "yes",
            ],
            ["ssh://, starttls://, udp://, sctp://, grpc://", "Not available", "no"],
            ["Suites, domain expiry, len() and has() conditions", "Not available", "no"],
            ["Stored results", "Not carried over: charts start empty", "no"],
        ],
        exporting: [
            {
                title: "Your config file",
                steps: [
                    "Find the config.yaml (or the file the GATUS_CONFIG_PATH variable names).",
                    "If it uses ${VARIABLES} for secrets, the preview names them. A channel or monitor whose address is not valid without the real value is left out: add it by hand. Everything else is kept as written: fill in the real values after the import.",
                ],
                code: "docker cp gatus:/config/config.yaml .",
            },
        ],
        importing: COMMON_STEPS("Gatus", "upload config.yaml or paste it in the box (up to 5 MB)"),
        carries: [
            "Endpoints of the supported kinds, with interval, timeout, method, headers, body, and the conditions that map to options.",
            "Alert channels from the alerting section, linked to the endpoints that alert through them, with the failure threshold as retries.",
            "External endpoints as push monitors, and the maintenance block as a recurring window.",
        ],
        leaves: [
            "Endpoints with a scheme Wakebird cannot check are listed as left out.",
            "Client settings such as OAuth2, a proxy or an SSH tunnel: the preview names the endpoints. Alert overrides for a group: it names the provider and the groups.",
            'Conditions with no equivalent are dropped with a warning. An exact body match becomes "contains".',
            "Gatus stores no history that can be read from the config, so charts start empty.",
            "Checks run at most every 20 seconds, so a 10 second interval is slowed to that.",
        ],
        mcp: 'Ask your agent: "import my Gatus config", and paste or point it at config.yaml. It shows a dry run, then imports once you agree.',
    },
    {
        slug: "checkmate",
        name: "Checkmate",
        summary:
            "Import a monitors export, or pull everything straight from your Checkmate server with your login.",
        why: [
            "Accounts and teams on one server, set up with one script.",
            "Alert channels, status pages and maintenance windows in the same place as the monitors.",
            "API keys and an MCP endpoint for scripts and agents.",
        ],
        mapping: [
            ["HTTP monitor", "HTTP monitor, with custom up codes as accepted status codes", "yes"],
            [
                "HTTP advanced matching: JSON path",
                "JSON path and comparison (equal, include, regex)",
                "yes",
            ],
            ["HTTP advanced matching: response text", "A keyword that must be present", "partly"],
            ["Ping", "Ping monitor", "yes"],
            ["Port", "TCP monitor", "yes"],
            ["DNS", "DNS monitor with the record type and resolver", "yes"],
            ["Heartbeat", "Push monitor, with a new push URL", "yes"],
            ["WebSocket", "WebSocket monitor", "yes"],
            ["Interval in milliseconds", "Seconds, at least 20", "yes"],
            ["Group and tags", "Group and tags", "yes"],
            [
                "Notifications: email, webhook, Slack, Discord, PagerDuty, Matrix, Telegram, ntfy",
                "Channels of the same kinds (live pull only)",
                "partly",
            ],
            [
                "Status pages",
                "Status pages with one group of the monitors they showed (live pull only)",
                "partly",
            ],
            [
                "Maintenance windows",
                "A one time, daily or weekly window (live pull only)",
                "partly",
            ],
            ["Docker, PageSpeed, hardware agents, game servers, gRPC", "Not available", "no"],
            ["Check history and incidents", "Not carried over", "no"],
        ],
        exporting: [
            {
                title: "A file: the monitors export",
                steps: [
                    "Open Checkmate's monitors page and choose Export, then JSON. This calls the export endpoint below.",
                    "Save the file. It holds the monitors only, because Checkmate's export does not link notifications.",
                ],
                code: 'curl -H "Authorization: Bearer $TOKEN" https://checkmate.example.com/api/v1/monitors/export/json -o checkmate.json',
            },
            {
                title: "Or: read it from the server",
                steps: [
                    "On the Import page choose Checkmate, enter your server's address, and the email and password you sign in with.",
                    "Wakebird signs in once and reads monitors, notifications, status pages and maintenance windows. The password is used for that request and not stored. The server must be reachable from the internet: private addresses are refused.",
                ],
            },
        ],
        importing: COMMON_STEPS(
            "Checkmate",
            "upload the export or enter your server's address and login (up to 5 MB)",
        ),
        carries: [
            "Monitors of the supported types, with the interval converted to seconds, up codes, matching rules, groups and tags.",
            "With the live pull: notification channels linked to their monitors, status pages and maintenance windows.",
            "Paused monitors stay paused.",
        ],
        leaves: [
            "Docker, PageSpeed, hardware and game monitors are listed as left out.",
            "Check history and incidents.",
            "Proxies, checks from other places, status page logos, and the names of tags and groups when Checkmate does not give them. The preview names the monitors.",
            "Status pages that are not published: anyone could open them in Wakebird.",
            "Maintenance windows for monitors on a status page. Checkmate does not show their titles and times to visitors, and Wakebird does.",
            "Repeating maintenance other than daily and weekly.",
        ],
        mcp: 'Ask your agent: "import my Checkmate monitors" and give it the export file\'s text. It shows a dry run, then imports once you agree. The login pull is on the Import page.',
    },
];

export const guideBySlug = (slug: string) => GUIDES.find((g) => g.slug === slug);

const WORD: Record<Support, string> = { yes: "Yes", partly: "Partly", no: "No" };
const cell = (s: string) => s.replace(/[\\|*_<`]/g, "\\$&");
const bullets = (items: readonly string[]) => items.map((i) => `- ${i}`).join("\n");
const steps = (items: readonly string[]) => items.map((i, n) => `${n + 1}. ${i}`).join("\n");
const fence = (code: string) => `\`\`\`bash\n${code}\n\`\`\``;

export const guideMarkdown = (g: Guide): string =>
    [
        `## Why switch\n\n${bullets(g.why)}`,
        [
            "## How it maps",
            `| In ${g.name} | In Wakebird | Carries over |\n| --- | --- | --- |\n` +
                g.mapping.map(([a, b, c]) => `| ${cell(a)} | ${cell(b)} | ${WORD[c]} |`).join("\n"),
        ].join("\n\n"),
        `## Export from ${g.name}\n\n` +
            g.exporting
                .map((e) =>
                    [`### ${e.title}`, steps(e.steps), ...(e.code ? [fence(e.code)] : [])].join(
                        "\n\n",
                    ),
                )
                .join("\n\n"),
        `## Import into Wakebird\n\n${steps(g.importing)}`,
        `## What carries over\n\n${bullets(g.carries)}`,
        `## What does not\n\n${bullets(g.leaves)}`,
        `## Your status page's own address\n\n${CUSTOM_DOMAIN}`,
        `## Or ask your agent\n\n${g.mcp}\n\n${fence("claude mcp add --transport http wakebird https://YOUR-SERVER/mcp")}\n\nThe \`import_config\` tool needs a connection with write access. Make a key under Settings, API keys, or sign in from the agent.`,
    ].join("\n\n");
