import { Schema } from "effect";
import { id, type ToolKit } from "../../../tools";

export const addGetMonitorTool = ({ service, read, api }: ToolKit) =>
    service.tool(
        read({
            name: "get_monitor",
            description:
                "One monitor in detail: its summary plus the last 50 checks, response times over the last 24 hours in 10 minute buckets, daily uptime for 30 days and its recent incidents, and its public badge addresses while badges are on (badges is null otherwise).",
            input: Schema.Struct({ id: id("A monitor id from list_monitors") }),
            execute: ({ input, orgId }) => api.getMonitor(orgId, input.id),
        }),
    );
