import type { ToolKit } from "../../../tools";

export const addListChannelsTool = ({ service, read, writes }: ToolKit) =>
    service.tool(
        read({
            name: "list_channels",
            description:
                "The notification channels (Slack, Discord, Telegram, Teams, PagerDuty, Pushover, ntfy, Gotify, Matrix, Opsgenie, webhook, email and more) that monitors can alert, with their settings. Secrets (URLs, keys, tokens) are shown only as a hint, such as the host or the last four characters.",
            execute: async ({ call }) => ({ channels: await writes.channel.list(call) }),
        }),
    );
