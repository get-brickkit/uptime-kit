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
        /** The monitor was down already, for another reason, and that incident is over. */
        replaces: Schema.optional(Schema.Boolean),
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
    subscriberMail: Schema.Struct({
        subscriberId: Schema.String,
        /** Null is the confirmation mail. */
        update: Schema.NullOr(
            Schema.Struct({
                title: Schema.String,
                detail: Schema.String,
                monitorId: Schema.optional(Schema.String),
            }),
        ),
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
