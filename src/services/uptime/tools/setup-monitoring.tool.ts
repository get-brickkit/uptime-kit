import { Schema } from "effect";
import { CHANNEL_KINDS } from "../../../schema";
import { CHANNEL_HELP, SLUG, type ToolKit } from "../../../tools";

export const addSetupMonitoringTool = ({ service, write, writes }: ToolKit) =>
    service.tool(
        write({
            name: "setup_monitoring",
            description:
                "The fastest way to start: give the addresses to watch and, if you want alerts, where. It adds the alert channel (or reuses one with the same kind and settings), creates a monitor for each address on it (or attaches the channel to the existing one), and can publish a status page over them. Returns ids and the public status page URL. Items fail on their own.",
            input: Schema.Struct({
                urls: Schema.Array(
                    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)),
                )
                    .check(Schema.isMinLength(1), Schema.isMaxLength(50))
                    .annotate({
                        description:
                            "https://example.com, host:port, tcp://host:port, ping://host, ws://host/path or a bare host name",
                    }),
                alert: Schema.optional(
                    Schema.Struct(
                        Object.fromEntries(
                            CHANNEL_KINDS.map((kind) => [
                                kind,
                                Schema.optional(
                                    Schema.Union([
                                        Schema.String.check(Schema.isMaxLength(2048)),
                                        Schema.Record(
                                            Schema.String,
                                            Schema.String.check(Schema.isMaxLength(4000)),
                                        ),
                                    ]),
                                ),
                            ]),
                        ),
                    ).annotate({
                        description: `Where to alert, by channel kind. A string is the kind's one required setting (a webhook URL, an email address, an integration key); an object is its settings: ${CHANNEL_HELP}`,
                    }),
                ),
                statusPage: Schema.optional(
                    Schema.Struct({
                        title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
                        slug: Schema.optional(
                            Schema.String.check(Schema.isPattern(new RegExp(SLUG))),
                        ),
                    }).annotate({ description: "Publish a status page showing all of them" }),
                ),
            }),
            perMinute: 10,
            execute: ({ input, call, orgId }) => writes.setup(call, orgId, input),
        }),
    );
