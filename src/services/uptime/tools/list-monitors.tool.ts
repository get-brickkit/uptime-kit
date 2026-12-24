import type { ToolKit } from "../../../tools";

export const addListMonitorsTool = ({ service, read, api }: ToolKit) =>
    service.tool(
        read({
            name: "list_monitors",
            description:
                "List every monitor with its current state (up, down or pending), whether it is paused or in maintenance, uptime over 24 hours and 30 days (percent, null before any check), average response time and the last check. Start here to find a monitor id.",
            execute: ({ orgId }) => api.listMonitors(orgId),
        }),
    );
