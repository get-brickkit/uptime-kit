import { Schema } from "effect";
import { Overview } from "../../../queries";
import { Actor } from "../actor";
import { Queries } from "../context";
import { uptime } from "../uptime.service";

export const overview = uptime.action({
    name: "overview",
    description: "Every monitor with its state, heartbeats, uptime and latency",
    method: "GET",
    input: Schema.Struct({}),
    output: Overview,
    execute: function* () {
        const queries = yield* Queries;
        return yield* queries.overview((yield* Actor).org.id);
    },
});
