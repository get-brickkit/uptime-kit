import { Schema } from "effect";
import type { ToolKit } from "../../../tools";

export const addRecentChangesTool = ({ service, read, api }: ToolKit) =>
    service.tool(
        read({
            name: "recent_changes",
            description:
                "State changes since a time, newest first: down, up, maintenance_started and maintenance_ended, each with the monitor. Call it on an interval with the time of your last call to notice what changed.",
            input: Schema.Struct({
                since: Schema.String.check(Schema.isMaxLength(40)).annotate({
                    description: "ISO 8601 time, such as 2026-01-31T12:00:00Z",
                }),
            }),
            execute: ({ input, orgId }) => api.recentChanges(orgId, input.since),
        }),
    );
