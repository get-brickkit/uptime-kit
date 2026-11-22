import { Schema } from "effect";

/**
 * The events a check records when a monitor changes state, as `uptime.<name>`.
 * `incidentId` is derived from the monitor and the start of its failures, so a
 * re-sent event names the same incident.
 */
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
    /** Sent again while a monitor stays down, when it asks to be reminded. */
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
