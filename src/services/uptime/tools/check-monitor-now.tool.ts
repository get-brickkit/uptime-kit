import { Schema } from "effect";
import { id, writing, type ToolKit } from "../../../tools";

export const addCheckMonitorNowTool = ({ service, write, writes }: ToolKit) =>
    service.tool(
        write({
            name: "check_monitor_now",
            description:
                "Probe a monitor right now, record the result and return it (ok, status, response time, error). Limited to 30 a minute.",
            input: Schema.Struct({ id: id("A monitor id from list_monitors") }),
            annotations: { ...writing, openWorldHint: true },
            execute: ({ input, call }) => writes.monitor.checkNow(call, input.id),
        }),
    );
