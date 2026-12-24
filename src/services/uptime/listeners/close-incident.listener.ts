import { Effect } from "effect";
import { incidents } from "../resources/incident/incidents.table";
import { q } from "../shared";
import type { Kit } from "../kit";

export const addCloseIncident = ({ service, db }: Kit) => {
    const { events } = service;

    return service.listener({
        name: "close-incident",
        on: events.monitorUp,
        run: ({ payload: p }) =>
            q(() =>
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
            ).pipe(Effect.asVoid),
    });
};
