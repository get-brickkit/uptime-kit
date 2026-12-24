import { Schema } from "effect";
import { id, destructive, type ToolKit } from "../../../tools";

export const addDeleteMonitorTool = ({ service, write, writes }: ToolKit) =>
    service.tool(
        write({
            name: "delete_monitor",
            description: "Delete a monitor for good, with its check history and incidents.",
            input: Schema.Struct({ id: id("A monitor id from list_monitors") }),
            annotations: destructive,
            execute: async ({ input, call }) => {
                await writes.monitor.remove(call, input.id);
                return { ok: true, id: input.id };
            },
        }),
    );
