import { Schema } from "effect";
import { id, write, writing } from "../../../tools";
import { badgeUrls } from "../../../badges";
import { uptime } from "../uptime.service";

export const setMonitorBadgesTool = uptime.tool(
    write({
        name: "set_monitor_badges",
        description:
            "Turn the public badges (SVG images of status, uptime and response time, for a README or a site) of a monitor on or off. Anyone with the addresses can see that monitor's figures, so they are off until asked for. rotate gives new addresses and ends the old ones.",
        input: Schema.Struct({
            id: id("A monitor id from list_monitors"),
            enabled: Schema.Boolean,
            rotate: Schema.optional(Schema.Boolean),
        }),
        annotations: { ...writing, idempotentHint: true },
        execute: async ({ input, call, baseURL }) => {
            const { token, timed } = await call("setMonitorBadges", input);
            return { ok: true, badges: token ? badgeUrls(baseURL, token, timed) : null };
        },
    }),
);
