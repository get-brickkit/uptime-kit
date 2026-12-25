import { read } from "../../../tools";
import { uptime } from "../uptime.service";

export const listChannelsTool = uptime.tool(
    read({
        name: "list_channels",
        description:
            "The notification channels (Slack, Discord, Telegram, Teams, PagerDuty, Pushover, ntfy, Gotify, Matrix, Opsgenie, Apprise, webhook, email and more) that monitors can alert, with their settings. Secrets (URLs, keys, tokens) are shown only as a hint, such as the host or the last four characters. lastFailure is the last alert that a channel could not deliver (when, why and for which monitor or location), kept until an alert or test_channel gets through. Null means that nothing is known to be wrong.",
        execute: async ({ call, writes }) => ({ channels: await writes.channel.list(call) }),
    }),
);
