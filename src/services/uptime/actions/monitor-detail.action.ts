import { Schema } from "effect";
import * as Brick from "@brickkit/core";
import { Detail } from "../../../queries";
import { Actor } from "../actor";
import type { Kit } from "../kit";

export const addMonitorDetail = ({ service, queries }: Kit) =>
    service.action({
        name: "monitorDetail",
        description: "A monitor's 24 hour chart, daily uptime and latest incidents",
        method: "GET",
        input: Schema.Struct({ id: Schema.String }),
        output: Detail,
        execute: function* ({ input }) {
            const found = yield* queries.detail((yield* Actor).org.id, input.id);
            if (!found) return yield* new Brick.NotFound({ message: "No such monitor" });
            return found;
        },
    });
