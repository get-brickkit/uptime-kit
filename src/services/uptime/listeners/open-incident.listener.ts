import { Effect } from "effect";
import { incidents } from "../resources/incident/incidents.table";
import { q } from "../shared";
import type { Kit } from "../kit";

/**
 * Three listeners on the events a check records (down, a reminder while still down, up). Delivery is at least
 * once, so each is safe to run twice for the same event:
 *
 * - the incident rows are upserts on an id the check derived, whichever event arrives first;
 * - a notification is logged under `<delivery id>:<channel id>` once it is sent, and a retry skips what is logged.
 */
export const addOpenIncident = ({ service, db }: Kit) => {
    const { events } = service;

    return service.listener({
        name: "open-incident",
        on: events.monitorDown,
        run: ({ payload: p }) =>
            q(() =>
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
            ).pipe(Effect.asVoid),
    });
};
