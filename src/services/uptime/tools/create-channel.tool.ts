import { Schema } from "effect";
import { CHANNEL_KINDS } from "../../../schema";
import { CHANNEL_HELP, oneOf, type ToolKit } from "../../../tools";
import { configOf } from "../../../writes";

export const addCreateChannelTool = ({ service, write, writes }: ToolKit) =>
    service.tool(
        write({
            name: "create_channel",
            description: `Add a notification channel. Pass its id in channelIds of create_monitors or update_monitor to get alerts. setup_monitoring does this for you. Settings by kind: ${CHANNEL_HELP}. For a kind with one required setting (slack, discord, teams, google_chat, mattermost, rocketchat: url; email: email; pagerduty: routingKey) you may pass target instead of config. Secrets are never shown again.`,
            input: Schema.Struct({
                kind: oneOf(CHANNEL_KINDS),
                config: Schema.optional(
                    Schema.Record(Schema.String, Schema.String.check(Schema.isMaxLength(4000)))
                        .check(Schema.isMaxProperties(20))
                        .annotate({ description: "The kind's settings, by name" }),
                ),
                target: Schema.optional(
                    Schema.String.check(Schema.isMaxLength(2048)).annotate({
                        description:
                            "Shorthand for the one required setting: a webhook URL, an email address or an integration key",
                    }),
                ),
                name: Schema.optional(
                    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)).annotate({
                        description: "Default: the kind",
                    }),
                ),
                sendOnRecovery: Schema.optional(
                    Schema.Boolean.annotate({
                        description:
                            "Tell this channel when a monitor is back up. Default true. Off leaves a PagerDuty or Opsgenie alert open",
                    }),
                ),
                sign: Schema.optional(
                    Schema.Boolean.annotate({
                        description:
                            "webhook: sign each request (standard-webhooks) and return the signing secret, once",
                    }),
                ),
            }),
            execute: async ({ input, call }) => {
                const config = configOf(input.kind, input.config ?? input.target ?? {});
                const made = await writes.channel.create(call, {
                    name: input.name ?? input.kind[0]!.toUpperCase() + input.kind.slice(1),
                    kind: input.kind,
                    config,
                    ...(input.sendOnRecovery === undefined
                        ? {}
                        : { sendOnRecovery: input.sendOnRecovery }),
                });
                const signingSecret =
                    input.sign && input.kind === "webhook"
                        ? await writes.channel.sign(call, made.id)
                        : undefined;
                return {
                    ok: true,
                    id: made.id,
                    kind: input.kind,
                    ...(signingSecret ? { signingSecret } : {}),
                };
            },
        }),
    );
