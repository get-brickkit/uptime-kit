/**
 * Every monitor type, and what sets it apart. A new type is added to MONITOR_TYPES first: the compiler then
 * lists each table and `switch` that has to answer for it.
 */
export const MONITOR_TYPES = [
    "http",
    "tcp",
    "cert",
    "ping",
    "dns",
    "websocket",
    "push",
    "alertmanager",
    "statuspage",
] as const;
export type MonitorType = (typeof MONITOR_TYPES)[number];

export type MonitorSetting =
    | "request"
    | "keyword"
    | "ignoreTls"
    | "json"
    | "dnsRecord"
    | "certWarn"
    | "maxResponse"
    | "statusPage";

/** What the monitor is pointed at. "secret" is an address Wakebird makes, which is called from outside. */
type Address =
    | { readonly address: "url"; readonly example: string }
    | { readonly address: "host" | "hostPort" }
    | { readonly address: "secret"; readonly path: string; readonly defaultName: string };

export type MonitorKind = Address & {
    readonly label: string;
    /**
     * Where its checks come from: a probe of the service, a job's heartbeat, the alerts sent to it, or the page
     * where a provider says how it is doing.
     */
    readonly source: "probe" | "heartbeat" | "alerts" | "page";
    /** The settings only some types have. */
    readonly settings: readonly MonitorSetting[];
};

export const MONITOR_KINDS: Readonly<Record<MonitorType, MonitorKind>> = {
    http: {
        label: "Website or API (HTTP)",
        address: "url",
        example: "https://example.com/health",
        source: "probe",
        settings: ["request", "keyword", "ignoreTls", "json", "maxResponse"],
    },
    tcp: { label: "TCP port", address: "hostPort", source: "probe", settings: ["maxResponse"] },
    cert: {
        label: "Certificate expiry (HTTPS)",
        address: "url",
        example: "https://example.com",
        source: "probe",
        settings: ["certWarn"],
    },
    ping: { label: "Ping (ICMP)", address: "host", source: "probe", settings: ["maxResponse"] },
    dns: {
        label: "DNS record",
        address: "host",
        source: "probe",
        settings: ["dnsRecord", "keyword", "maxResponse"],
    },
    websocket: {
        label: "WebSocket",
        address: "url",
        example: "wss://example.com/socket",
        source: "probe",
        settings: ["ignoreTls", "maxResponse"],
    },
    push: {
        label: "Heartbeat (push)",
        address: "secret",
        path: "/api/push/",
        defaultName: "Heartbeat",
        source: "heartbeat",
        settings: [],
    },
    alertmanager: {
        label: "Prometheus Alertmanager",
        address: "secret",
        path: "/api/alertmanager/",
        defaultName: "Alertmanager",
        source: "alerts",
        settings: [],
    },
    statuspage: {
        label: "Status page of a provider",
        address: "url",
        example: "https://status.example.com",
        source: "page",
        settings: ["statusPage"],
    },
};

const ASKS_ON_DEMAND: Readonly<Record<MonitorKind["source"], boolean>> = {
    probe: true,
    page: true,
    heartbeat: false,
    alerts: false,
};
/** Whether Wakebird asks an address, so that the check has a timeout and a person can have it made now. */
export const asksOnDemand = (type: MonitorType): boolean =>
    ASKS_ON_DEMAND[MONITOR_KINDS[type].source];

export const isMonitorType = (value: string): value is MonitorType =>
    (MONITOR_TYPES as readonly string[]).includes(value);

export const hasSetting = (type: MonitorType, setting: MonitorSetting): boolean =>
    MONITOR_KINDS[type].settings.includes(setting);

/** The address a monitor of a "secret" type is called on, or null for the types that probe one. */
export const secretUrl = (base: string, type: MonitorType, token: string): string | null => {
    const kind = MONITOR_KINDS[type];
    return kind.address === "secret" ? `${base.replace(/\/$/, "")}${kind.path}${token}` : null;
};

export const unhandled = (value: never): never => {
    throw new Error(`Unhandled case: ${String(value)}`);
};
