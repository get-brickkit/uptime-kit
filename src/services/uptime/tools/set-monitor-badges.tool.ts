import { Schema } from "effect";
import { id, writing, type ToolKit } from "../../../tools";
import { badgeUrls } from "../../../badges";

export const addSetMonitorBadgesTool = ({ service, write, baseURL }: ToolKit) =>
    service.tool(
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
            execute: async ({ input, call }) => {
                const { token } = await call("setMonitorBadges", input);
                return { ok: true, badges: token ? badgeUrls(baseURL, token) : null };
            },
        }),
    );
