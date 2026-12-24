import { Schema } from "effect";
import { id, write, writing } from "../../../tools";
import { uptime } from "../uptime.service";

export const testChannelTool = uptime.tool(
    write({
        name: "test_channel",
        description:
            "Send a test notification through a channel and say whether it was delivered. Limited to 5 a minute.",
        input: Schema.Struct({ id: id("A channel id from list_channels") }),
        annotations: { ...writing, openWorldHint: true },
        execute: ({ input, call, writes }) => writes.channel.test(call, input.id),
    }),
);
