import { Schema } from "effect";
import * as Brick from "@brickkit/core";
import { Detail } from "../../../queries";
import { Actor } from "../actor";
import { Queries } from "../context";
import { uptime } from "../uptime.service";

export const monitorDetail = uptime.action({
    name: "monitorDetail",
    description: "A monitor's 24 hour chart, daily uptime and latest incidents",
    method: "GET",
    input: Schema.Struct({ id: Schema.String }),
    output: Detail,
    execute: function* ({ input }) {
        const queries = yield* Queries;
        const found = yield* queries.detail((yield* Actor).org.id, input.id);
        if (!found) return yield* new Brick.NotFound({ message: "No such monitor" });
        return found;
    },
});
