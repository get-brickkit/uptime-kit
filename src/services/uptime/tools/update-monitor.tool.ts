import { Schema } from "effect";
import { MONITOR_FIELDS, id, write, writing } from "../../../tools";
import { uptime } from "../uptime.service";

export const updateMonitorTool = uptime.tool(
    write({
        name: "update_monitor",
        description:
            "Change a monitor's settings. Send only what changes. Use pause_monitor to pause or resume it. Saved header values are not sent to another server: when url changes scheme, host or port, or a Host header is added, changed or removed, send headers with their values again (ask the person), or [] to drop them. A changed Host header also needs url again when the saved one has a query.",
        input: Schema.Struct({
            id: id("A monitor id from list_monitors"),
            url: Schema.optional(
                Schema.String.check(Schema.isMaxLength(2048)).annotate({
                    description: "The new address (http, cert, websocket and statuspage)",
                }),
            ),
            host: Schema.optional(
                Schema.String.check(Schema.isMaxLength(253)).annotate({
                    description: "The new host (tcp)",
                }),
            ),
            port: Schema.optional(
                Schema.Int.check(
                    Schema.isGreaterThanOrEqualTo(1),
                    Schema.isLessThanOrEqualTo(65535),
                ).annotate({ description: "The new port (tcp)" }),
            ),
            ...MONITOR_FIELDS,
        }),
        annotations: { ...writing, idempotentHint: true },
        execute: async ({ input: { id, ...data }, call, writes }) => {
            await writes.monitor.update(call, id, data);
            return { ok: true, id };
        },
    }),
);
