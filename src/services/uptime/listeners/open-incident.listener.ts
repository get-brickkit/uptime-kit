import { incidents } from "../resources/incident/incidents.table";
import { Db } from "../context";
import { q } from "../shared";
import { uptime } from "../uptime.service";

/** Delivery is at least once and in any order, so the row is an upsert on an id the check derived. */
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
