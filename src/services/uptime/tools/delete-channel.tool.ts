import { Schema } from "effect";
import { id, destructive, type ToolKit } from "../../../tools";

export const addDeleteChannelTool = ({ service, write, writes }: ToolKit) =>
    service.tool(
        write({
            name: "delete_channel",
            description:
                "Delete a notification channel. Monitors that used it stop alerting there.",
            input: Schema.Struct({ id: id("A channel id from list_channels") }),
            annotations: destructive,
            execute: async ({ input, call }) => {
                await writes.channel.remove(call, input.id);
                return { ok: true, id: input.id };
            },
        }),
    );
