import { Schema } from "effect";
import { oneOf, ids, MONITOR_FIELDS, type ToolKit } from "../../../tools";
import { message } from "../../../writes";

export const addCreateMonitorsTool = ({ service, write, writes }: ToolKit) =>
    service.tool(
        write({
            name: "create_monitors",
            description:
                "Start monitoring up to 50 addresses at once. Each item needs only a url: https://example.com (checked over HTTP), host:port or tcp://host:port (a TCP connection), ping://host (ICMP ping), ws://host/path (a WebSocket upgrade), or a bare host name (HTTPS). Set type push for a heartbeat monitor (no url; the answer has the address the job must call) and type dns to resolve a name (url is the name; set dnsType). Each is created on its own, so one bad address does not stop the rest; the answer lists an id or an error for every item.",
            input: Schema.Struct({
                monitors: Schema.Array(
                    Schema.Struct({
                        url: Schema.optional(
                            Schema.String.check(Schema.isMaxLength(2048)).annotate({
                                description:
                                    "What to watch. Not needed for push. ping://host or a bare host with type ping; a host name with type dns; ws:// or wss:// for websocket",
                            }),
                        ),
                        type: Schema.optional(
                            oneOf(["http", "tcp", "cert", "ping", "dns", "push", "websocket"]),
                        ),
                        ...MONITOR_FIELDS,
                    }),
                ).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
                channelIds: Schema.optional(
                    ids("Channels to alert for every monitor that has no channelIds of its own"),
                ),
            }),
            perMinute: 20,
            execute: async ({ input, call }) => {
                const results: Record<string, unknown>[] = [];
                for (const spec of input.monitors)
                    try {
                        results.push({
                            url: spec.url ?? spec.type,
                            ok: true,
                            ...(await writes.monitor.create(call, {
                                ...spec,
                                channelIds: spec.channelIds ?? input.channelIds,
                            })),
                        });
                    } catch (cause) {
                        results.push({
                            url: spec.url ?? spec.type,
                            ok: false,
                            error: message(cause),
                        });
                    }
                return { results };
            },
        }),
    );
