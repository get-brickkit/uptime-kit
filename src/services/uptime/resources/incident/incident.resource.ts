import * as Brick from "@brickkit/core";
import { incidents } from "./incidents.table";
import { inOrg } from "../../shared";
import type { Kit } from "../../kit";

export const addIncidentResource = ({ service }: Kit) =>
    Brick.crud(service, {
        name: "incident",
        table: incidents,
        id: incidents.id,
        access: inOrg(incidents),
        operations: { create: false, update: false, delete: false },
        fields: {
            id: { read: true },
            monitorId: { read: true, filter: ["eq"] },
            startedAt: { read: true, sort: true },
            resolvedAt: { read: true },
            durationMs: { read: true },
            reason: { read: true },
        },
    });
