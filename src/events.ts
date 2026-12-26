import { Schema } from "effect";

/** Set in the outbox when an alert waits for one channel of its monitor. See `AlertPayload` in src/waiting-alerts.ts. */
const waiting = {
    channelId: Schema.optional(Schema.String),
    alone: Schema.optional(Schema.Boolean),
    notBefore: Schema.optional(Schema.Number),
};

export const uptimeEvents = {
    monitorDown: Schema.Struct({
        ...waiting,
        orgId: Schema.String,
        monitorId: Schema.String,
        name: Schema.String,
        incidentId: Schema.String,
        since: Schema.Number,
        at: Schema.Number,
        reason: Schema.String,
        /** The monitor was down already, for another reason, and that incident is over. */
        replaces: Schema.optional(Schema.Boolean),
    }),
    monitorReminder: Schema.Struct({
        ...waiting,
        orgId: Schema.String,
        monitorId: Schema.String,
        name: Schema.String,
        incidentId: Schema.String,
        since: Schema.Number,
        at: Schema.Number,
        reason: Schema.String,
    }),
    subscriberMail: Schema.Struct({
        subscriberId: Schema.String,
        update: Schema.NullOr(
            Schema.Struct({
                title: Schema.String,
                detail: Schema.String,
                monitorId: Schema.optional(Schema.String),
            }),
        ),
    }),
    locationOffline: Schema.Struct({
        orgId: Schema.String,
        locationId: Schema.String,
        name: Schema.String,
        /** The last time it called. */
        since: Schema.Number,
        at: Schema.Number,
        upgrade: Schema.Boolean,
    }),
    locationOnline: Schema.Struct({
        orgId: Schema.String,
        locationId: Schema.String,
        name: Schema.String,
        since: Schema.Number,
        at: Schema.Number,
    }),
    /** Nothing checks these monitors, because the check itself crashes. The location is the one whose channel is told. */
    checksBroken: Schema.Struct({
        orgId: Schema.String,
        locationId: Schema.String,
        name: Schema.String,
        monitors: Schema.Array(Schema.String),
        locations: Schema.Array(Schema.String),
        at: Schema.Number,
    }),
    monitorUp: Schema.Struct({
        ...waiting,
        orgId: Schema.String,
        monitorId: Schema.String,
        name: Schema.String,
        incidentId: Schema.String,
        since: Schema.Number,
        at: Schema.Number,
        durationMs: Schema.Number,
    }),
};
