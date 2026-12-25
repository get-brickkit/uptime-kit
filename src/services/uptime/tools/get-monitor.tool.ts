import { Schema } from "effect";
import { id, read } from "../../../tools";
import { uptime } from "../uptime.service";

export const getMonitorTool = uptime.tool(
    read({
        name: "get_monitor",
        description:
            'One monitor in detail: its summary plus the last 50 checks, response times over the last 24 hours in 10 minute buckets, daily uptime for 30 days and its recent incidents. For HTTP(S), lastCheck.timing and avgTiming (24 hour average of the successful checks, or of the failed ones when no successful one measured it: avgTimingOf says which) split the response time into dnsMs, connectMs, tlsMs, waitMs (first byte) and downloadMs, in milliseconds, null where a part did not happen; use them to say why a site is slow. Also its public badge addresses while badges are on (badges is null otherwise). An alertmanager monitor also shows its matchers, alertExpiryHours and lastCallAt, and has no response times; while it is down, lastCheck.error names the alerts. A statuspage monitor shows the components it follows (none is the whole page) and degradedIsDown; while it is down, lastCheck.error is what the provider says, or starts with "Cannot read the status page" when the page gave no answer, which says nothing about the provider. For a monitor checked from several locations, locations gives the last check of each.',
        input: Schema.Struct({ id: id("A monitor id from list_monitors") }),
        execute: ({ input, orgId, api }) => api.getMonitor(orgId, input.id),
    }),
);
