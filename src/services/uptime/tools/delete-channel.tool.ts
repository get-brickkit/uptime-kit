import { Schema } from "effect";
import { destructive, id, write } from "../../../tools";
import { uptime } from "../uptime.service";

export const deleteChannelTool = uptime.tool(
    write({
        name: "delete_channel",
        description: "Delete a notification channel. Monitors that used it stop alerting there.",
        input: Schema.Struct({ id: id("A channel id from list_channels") }),
        annotations: destructive,
        execute: async ({ input, call, writes }) => {
            await writes.channel.remove(call, input.id);
            return { ok: true, id: input.id };
        },
    }),
);
