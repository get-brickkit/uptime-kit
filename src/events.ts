import { Schema } from "effect";

export const uptimeEvents = {
    monitorDown: Schema.Struct({
        orgId: Schema.String,
        monitorId: Schema.String,
        name: Schema.String,
        incidentId: Schema.String,
        since: Schema.Number,
        at: Schema.Number,
        reason: Schema.String,
    }),
    monitorReminder: Schema.Struct({
        orgId: Schema.String,
        monitorId: Schema.String,
        name: Schema.String,
        incidentId: Schema.String,
        since: Schema.Number,
        at: Schema.Number,
        reason: Schema.String,
    }),
    monitorUp: Schema.Struct({
        orgId: Schema.String,
        monitorId: Schema.String,
        name: Schema.String,
        incidentId: Schema.String,
        since: Schema.Number,
        at: Schema.Number,
        durationMs: Schema.Number,
    }),
};
