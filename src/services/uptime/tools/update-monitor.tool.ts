import { Schema } from "effect";
import { id, MONITOR_FIELDS, writing, type ToolKit } from "../../../tools";

export const addUpdateMonitorTool = ({ service, write, writes }: ToolKit) =>
    service.tool(
        write({
            name: "update_monitor",
            description:
                "Change a monitor's settings. Send only what changes. Use pause_monitor to pause or resume it.",
            input: Schema.Struct({
                id: id("A monitor id from list_monitors"),
                url: Schema.optional(
                    Schema.String.check(Schema.isMaxLength(2048)).annotate({
                        description: "The new address (http and cert)",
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
            execute: async ({ input: { id, ...data }, call }) => {
                await writes.monitor.update(call, id, data);
                return { ok: true, id };
            },
        }),
    );
