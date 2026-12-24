import { Schema } from "effect";
import { oneOf, type ToolKit } from "../../../tools";

export const addListIncidentsTool = ({ service, read, api }: ToolKit) =>
    service.tool(
        read({
            name: "list_incidents",
            description:
                "Incidents (periods a monitor was down), newest first, at most 100. Use state open for what is broken right now.",
            input: Schema.Struct({
                state: Schema.optional(oneOf(["open", "all"])),
                since: Schema.optional(
                    Schema.String.check(Schema.isMaxLength(40)).annotate({
                        description:
                            "ISO 8601 time. Only incidents that began or ended at or after it.",
                    }),
                ),
            }),
            execute: ({ input, orgId }) => api.listIncidents(orgId, input),
        }),
    );
