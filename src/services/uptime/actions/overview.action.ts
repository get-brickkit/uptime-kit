import { Schema } from "effect";
import { Overview } from "../../../queries";
import { Actor } from "../actor";
import type { Kit } from "../kit";

export const addOverview = ({ service, queries }: Kit) =>
    service.action({
        name: "overview",
        description: "Every monitor with its state, heartbeats, uptime and latency",
        method: "GET",
        input: Schema.Struct({}),
        output: Overview,
        execute: function* () {
            return yield* queries.overview((yield* Actor).org.id);
        },
    });
