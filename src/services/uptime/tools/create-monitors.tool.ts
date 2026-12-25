import { Schema } from "effect";
import { MONITOR_FIELDS, ids, oneOf, write } from "../../../tools";
import { message } from "../../../writes";
import { MONITOR_TYPES } from "../../../schema";
import { uptime } from "../uptime.service";

export const createMonitorsTool = uptime.tool(
    write({
        name: "create_monitors",
        description:
            "Start monitoring up to 50 addresses at once. Each item needs only a url: https://example.com (checked over HTTP), host:port or tcp://host:port (a TCP connection), ping://host (ICMP ping), ws://host/path (a WebSocket upgrade), or a bare host name (HTTPS). Set type push for a heartbeat monitor (no url; the answer has the address the job must call), type alertmanager for alerts from Prometheus (no url; the answer has the webhook address and the receivers block for alertmanager.yml, and a file that already has receivers: takes only the - name: entry under it, and a route has to send alerts to that receiver; it stays pending until Alertmanager first calls), type statuspage to follow the public status page of a provider such as GitHub (url is the page; it is down while they report an outage; an address is never taken for a status page without this type) and type dns to resolve a name (url is the name; set dnsType). Each is created on its own, so one bad address does not stop the rest; the answer lists an id or an error for every item.",
        input: Schema.Struct({
            monitors: Schema.Array(
                Schema.Struct({
                    url: Schema.optional(
                        Schema.String.check(Schema.isMaxLength(2048)).annotate({
                            description:
                                "What to watch. Not needed for push or alertmanager. ping://host or a bare host with type ping; a host name with type dns; ws:// or wss:// for websocket",
                        }),
                    ),
                    type: Schema.optional(oneOf(MONITOR_TYPES)),
                    ...MONITOR_FIELDS,
                }),
            ).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
            channelIds: Schema.optional(
                ids("Channels to alert for every monitor that has no channelIds of its own"),
            ),
        }),
        perMinute: 20,
        execute: async ({ input, call, writes }) => {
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
