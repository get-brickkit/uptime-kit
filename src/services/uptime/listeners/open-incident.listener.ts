import { incidents } from "../resources/incident/incidents.table";
import { Db } from "../context";
import { q } from "../shared";
import { uptime } from "../uptime.service";

/**
 * Opens the incident of a monitor that went down. Delivery is at least once, so it is safe to run twice
 * for the same event: the incident row is an upsert on an id the check derived, whichever event arrives first.
 */
export const openIncident = uptime.listener({
    name: "open-incident",
    on: uptime.events.monitorDown,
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
                    reason: p.reason,
                })
                .onConflictDoUpdate({
                    target: incidents.id,
                    set: { startedAt: p.since, reason: p.reason },
                }),
        );
    },
});
