import { Schema } from "effect";
import { id, write, writing } from "../../../tools";
import { uptime } from "../uptime.service";

export const checkMonitorNowTool = uptime.tool(
    write({
        name: "check_monitor_now",
        description:
            "Probe a monitor right now, record the result and return it (ok, status, response time, error). Limited to 30 a minute.",
        input: Schema.Struct({ id: id("A monitor id from list_monitors") }),
        annotations: { ...writing, openWorldHint: true },
        execute: ({ input, call, writes }) => writes.monitor.checkNow(call, input.id),
    }),
);
