import { Schema } from "effect";
import * as Brick from "@brickkit/core";
import { and, eq } from "drizzle-orm";
import { MAX_DURATION_MIN, windowProblem } from "../../../../../web/shared/maintenance";
import { MAINTENANCE_KINDS } from "../../../../schema";
import { maintenance } from "./maintenance.table";
import { monitors } from "../monitor/monitors.table";
import { Actor } from "../../actor";
import { error, oneOf, Ids, inOrg, ownIds } from "../../shared";
import type { Kit } from "../../kit";

export const addMaintenanceResource = ({ service }: Kit) => {
    const MaybeDate = Schema.NullOr(Schema.String.check(Schema.isMaxLength(10)));
    const blankToNull = (data: Record<string, unknown>) => {
        for (const k of ["activeFrom", "activeUntil"]) if (data[k] === "") data[k] = null;
    };

    return Brick.crud(service, {
        name: "maintenance",
        table: maintenance,
        id: maintenance.id,
        access: inOrg(maintenance),
        fields: {
            id: { read: true },
            title: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
            },
            kind: { read: true, create: true, update: true, schema: oneOf(MAINTENANCE_KINDS) },
            startsAt: {
                read: true,
                create: true,
                update: true,
                sort: true,
                schema: Schema.Int,
            },
            endsAt: { read: true, create: true, update: true, schema: Schema.Int },
            startTime: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMaxLength(5)),
            },
            durationMin: {
                read: true,
                create: true,
                update: true,
                schema: Schema.Int.check(
                    Schema.isGreaterThanOrEqualTo(1),
                    Schema.isLessThanOrEqualTo(MAX_DURATION_MIN),
                ),
            },
            timezone: {
                read: true,
                create: true,
                update: true,
                schema: Schema.String.check(Schema.isMaxLength(64)),
            },
            weekdays: {
                read: true,
                create: true,
                update: true,
                schema: Schema.Array(
                    Schema.Int.check(
                        Schema.isGreaterThanOrEqualTo(0),
                        Schema.isLessThanOrEqualTo(6),
                    ),
                ).check(Schema.isMaxLength(7)),
            },
            monthDays: {
                read: true,
                create: true,
                update: true,
                schema: Schema.Array(
                    Schema.Int.check(
                        Schema.isGreaterThanOrEqualTo(1),
                        Schema.isLessThanOrEqualTo(31),
                    ),
                ).check(Schema.isMaxLength(31)),
            },
            activeFrom: { read: true, create: true, update: true, schema: MaybeDate },
            activeUntil: { read: true, create: true, update: true, schema: MaybeDate },
            active: { read: true, create: true, update: true },
            activatedAt: { read: true },
            monitorIds: { read: true, create: true, update: true, schema: Ids },
        },
        hooks: {
            beforeCreate: function* ({ data, tx }) {
                const org = (yield* Actor).org.id;
                data.orgId = org;
                blankToNull(data);
                data.activatedAt = Date.now();
                const problem = windowProblem(data as never);
                if (problem) error.BAD_REQUEST(problem);
                if (!(yield* ownIds(tx, monitors, data.monitorIds, org)))
                    error.BAD_REQUEST("Unknown monitor");
            },
            beforeUpdate: function* ({ id, data, tx }) {
                const org = (yield* Actor).org.id;
                const [row]: (typeof maintenance.$inferSelect)[] = yield* tx
                    .select()
                    .from(maintenance)
                    .where(and(eq(maintenance.id, String(id)), eq(maintenance.orgId, org)));
                blankToNull(data);
                if (row) {
                    const problem = windowProblem({ ...row, ...data });
                    if (problem) error.BAD_REQUEST(problem);
                    if (
                        (data.active === true && !row.active) ||
                        (data.kind === "manual" && row.kind !== "manual")
                    )
                        data.activatedAt = Date.now();
                }
                if (
                    data.monitorIds !== undefined &&
                    !(yield* ownIds(tx, monitors, data.monitorIds, org))
                )
                    error.BAD_REQUEST("Unknown monitor");
            },
        },
    });
};
