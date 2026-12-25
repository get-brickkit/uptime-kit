import { CHANNEL_KINDS, type ChannelConfig, type ChannelKind } from "../web/shared/channel-kinds";

import { MONITOR_TYPES, type MonitorType } from "../web/shared/monitor-types";

export { MONITOR_TYPES, type MonitorType };
export type MonitorState = "pending" | "up" | "down";
export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"] as const;
export const JSON_OPS = ["==", "!=", "contains", "<", ">", "regex"] as const;
export const DNS_TYPES = ["A", "AAAA", "CNAME", "MX", "TXT", "NS"] as const;
export type Tag = { name: string; color: string };
export type Header = { name: string; value: string };

export { CHANNEL_KINDS, type ChannelConfig, type ChannelKind };

export const PAGE_THEMES = ["auto", "light", "dark"] as const;
export type PageTheme = (typeof PAGE_THEMES)[number];
export const EMAIL_UPDATES = ["off", "posts", "all"] as const;
export type EmailUpdates = (typeof EMAIL_UPDATES)[number];

export type Group = { name: string; monitorIds: string[] };

export const SEVERITIES = ["info", "minor", "major", "critical"] as const;
export type Severity = (typeof SEVERITIES)[number];

export { MAINTENANCE_KINDS, type MaintenanceKind } from "../web/shared/maintenance";

export { monitors } from "./services/uptime/resources/monitor/monitors.table";
export { checks } from "./services/uptime/tables/checks.table";
export { locations } from "./services/uptime/tables/locations.table";
export { locationChecks } from "./services/uptime/tables/location-checks.table";
export { dailyStats } from "./services/uptime/tables/daily-stats.table";
export { monitorAlerts } from "./services/uptime/tables/monitor-alerts.table";
export { incidents } from "./services/uptime/resources/incident/incidents.table";
export { channels } from "./services/uptime/resources/channel/channels.table";
export { notificationLog } from "./services/uptime/tables/notification-log.table";
export { statusPages } from "./services/uptime/resources/status-page/status-pages.table";
export { statusPosts } from "./services/uptime/resources/status-post/status-posts.table";
export { statusSubscribers } from "./services/uptime/tables/status-subscribers.table";
export { maintenance } from "./services/uptime/resources/maintenance/maintenance.table";
export { outbox } from "./services/uptime/tables/outbox.table";
export { schedules } from "./services/uptime/tables/schedules.table";
export { instanceSettings } from "./services/uptime/tables/instance-settings.table";
export { setupLink } from "./services/uptime/tables/setup-link.table";
