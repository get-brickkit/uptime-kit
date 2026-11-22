/** What each kind of notification channel is configured with. Pure data, shared by the server (validation, masking) and the page (the form). */

export const CHANNEL_KINDS = [
    "webhook",
    "slack",
    "discord",
    "email",
    "telegram",
    "teams",
    "pagerduty",
    "pushover",
    "ntfy",
    "gotify",
    "google_chat",
    "matrix",
    "mattermost",
    "rocketchat",
    "opsgenie",
] as const;
export type ChannelKind = (typeof CHANNEL_KINDS)[number];

/** A channel's settings: every value is text, so one form and one column hold them all. Secret ones are masked on every read. */
export type ChannelConfig = Record<string, string>;

export interface FieldSpec {
    name: string;
    label: string;
    input: "text" | "url" | "email" | "password" | "select" | "textarea";
    required?: boolean;
    /** Never returned to a client: reads show a hint, and an update that leaves it empty keeps what was saved. */
    secret?: boolean;
    /** Used when the field is left empty. */
    fallback?: string;
    choices?: readonly (readonly [string, string])[];
    placeholder?: string;
    hint?: string;
}

const url = (label = "Webhook URL", placeholder = "https://"): FieldSpec => ({
    name: "url",
    label,
    input: "url",
    required: true,
    secret: true,
    placeholder,
    hint: "Treated as a secret: it is never shown again after saving.",
});
const secret = (name: string, label: string, required = true): FieldSpec => ({
    name,
    label,
    input: "password",
    required,
    secret: true,
});
const server = (name: string, label: string, fallback?: string): FieldSpec => ({
    name,
    label,
    input: "url",
    required: fallback === undefined,
    ...(fallback === undefined ? {} : { fallback, placeholder: fallback }),
});

export const CHANNEL_SPECS: Record<ChannelKind, { label: string; fields: readonly FieldSpec[] }> = {
    slack: { label: "Slack incoming webhook", fields: [url()] },
    discord: { label: "Discord webhook", fields: [url()] },
    webhook: {
        label: "Generic webhook (JSON POST)",
        fields: [
            url("Endpoint URL"),
            {
                name: "headers",
                label: "Extra headers (Name: value, one per line)",
                input: "textarea",
                secret: true,
            },
            {
                name: "bodyTemplate",
                label: "Body template (JSON)",
                input: "textarea",
                placeholder: '{"text": "{{monitor.name}} is {{status}}: {{message}}"}',
                hint: "Placeholders: {{monitor.name}} {{monitor.url}} {{event}} {{status}} {{message}} {{time}}. Empty sends the standard notice.",
            },
        ],
    },
    email: {
        label: "Email",
        fields: [
            { name: "email", label: "Email address", input: "email", required: true, secret: true },
        ],
    },
    telegram: {
        label: "Telegram",
        fields: [
            secret("botToken", "Bot token"),
            { name: "chatId", label: "Chat ID", input: "text", required: true },
            { name: "threadId", label: "Topic (thread) ID, optional", input: "text" },
        ],
    },
    teams: { label: "Microsoft Teams (workflow webhook)", fields: [url("Workflow webhook URL")] },
    pagerduty: {
        label: "PagerDuty (Events API v2)",
        fields: [secret("routingKey", "Integration (routing) key")],
    },
    pushover: {
        label: "Pushover",
        fields: [
            secret("userKey", "User key"),
            secret("appToken", "Application token"),
            {
                name: "priority",
                label: "Priority",
                input: "select",
                fallback: "0",
                choices: [
                    ["-2", "Lowest"],
                    ["-1", "Low"],
                    ["0", "Normal"],
                    ["1", "High"],
                    ["2", "Emergency (repeats until acknowledged)"],
                ],
            },
        ],
    },
    ntfy: {
        label: "ntfy",
        fields: [
            server("server", "Server", "https://ntfy.sh"),
            { name: "topic", label: "Topic", input: "text", required: true },
            secret("token", "Access token, optional", false),
            {
                name: "priority",
                label: "Priority",
                input: "select",
                fallback: "3",
                choices: [
                    ["1", "Min"],
                    ["2", "Low"],
                    ["3", "Default"],
                    ["4", "High"],
                    ["5", "Urgent"],
                ],
            },
        ],
    },
    gotify: {
        label: "Gotify",
        fields: [
            server("server", "Server"),
            secret("appToken", "Application token"),
            {
                name: "priority",
                label: "Priority (0 to 10)",
                input: "select",
                fallback: "5",
                choices: ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10"].map(
                    (n) => [n, n] as const,
                ),
            },
        ],
    },
    google_chat: { label: "Google Chat webhook", fields: [url()] },
    matrix: {
        label: "Matrix",
        fields: [
            server("homeserver", "Homeserver"),
            {
                name: "roomId",
                label: "Room ID",
                input: "text",
                required: true,
                placeholder: "!abc:example.org",
            },
            secret("accessToken", "Access token"),
        ],
    },
    mattermost: { label: "Mattermost webhook", fields: [url()] },
    rocketchat: { label: "Rocket.Chat webhook", fields: [url()] },
    // Opsgenie's support ends April 5, 2027, but Atlassian keeps this alert API running for Jira Service Management.
    opsgenie: {
        label: "Opsgenie or Jira Service Management (alert API)",
        fields: [
            secret("apiKey", "API key"),
            {
                name: "region",
                label: "Region",
                input: "select",
                fallback: "us",
                choices: [
                    ["us", "US"],
                    ["eu", "EU"],
                ],
            },
        ],
    },
};

/** The names of settings that may be shown to a client. Everything else is masked, including a name nobody knows. */
export const PUBLIC_FIELDS: ReadonlySet<string> = new Set(
    Object.values(CHANNEL_SPECS).flatMap((s) =>
        s.fields.filter((f) => !f.secret).map((f) => f.name),
    ),
);

/** `webhook` only: the key the body is signed with. Set by the server, shown once, never accepted from a client. */
export const SIGNING_FIELD = "secret";
