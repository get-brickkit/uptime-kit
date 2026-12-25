import { read } from "../../../tools";
import { uptime } from "../uptime.service";

export const listMonitorsTool = uptime.tool(
    read({
        name: "list_monitors",
        description:
            "List every monitor with its current state (up, down or pending), whether it is paused or in maintenance, uptime over 24 hours and 30 days (percent, null before any check), average response time and the last check. checked false means no location checks it, so its state is old. decided false means too few of its locations answered the last time to change its state. broken lists the locations where the check itself crashed the last time, with the time: a fault in Wakebird that says nothing about the site and has no vote. Start here to find a monitor id.",
        execute: ({ orgId, api }) => api.listMonitors(orgId),
    }),
);
