/** The location the server itself checks from. It has no row until someone renames it. */
export const SERVER_LOCATION = "server";
export const SERVER_NAME = "This server";
export const LOCATION_RULES = ["any", "most", "all"] as const;
export type LocationRule = (typeof LOCATION_RULES)[number];
export const MAX_LOCATIONS = 20;

/** Only a check Wakebird makes itself can be made somewhere else: a push is received, not made. */
const PROBED: readonly string[] = ["http", "tcp", "cert", "ping", "dns", "websocket"];
export const hasLocations = (type: string): boolean => PROBED.includes(type);

/** Checked from a worker, alone or beside the server: such a monitor is checked in rounds. */
export const isLocated = (m: { locationIds: readonly string[] }): boolean =>
    m.locationIds.some((id) => id !== SERVER_LOCATION);

/** `waiting` never called; `upgrade` speaks another version of the protocol. */
export type LocationStatus = "online" | "offline" | "waiting" | "upgrade";
