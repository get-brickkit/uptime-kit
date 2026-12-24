import { incidents } from "../resources/incident/incidents.table";
import { Db } from "../context";
import { q } from "../shared";
import { uptime } from "../uptime.service";

/**
 * Closes the incident of a monitor that came back up. Delivery is at least once, so it is safe to run twice
 * for the same event: the incident row is an upsert on an id the check derived, whichever event arrives first.
 */
export const closeIncident = uptime.listener({
    name: "close-incident",
    on: uptime.events.monitorUp,
    run: function* ({ payload: p }) {
        const db = yield* Db;
        yield* q(() =>
            db
                .insert(incidents)
                .values({
                    id: p.incidentId,
                    orgId: p.orgId,
                    monitorId: p.monitorId,
                    startedAt: p.since,
                    resolvedAt: p.at,
                    durationMs: p.durationMs,
                })
                .onConflictDoUpdate({
                    target: incidents.id,
                    set: { resolvedAt: p.at, durationMs: p.durationMs },
                }),
        );
    },
});
