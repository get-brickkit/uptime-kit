import { Schema } from "effect";
import type { ToolKit } from "../../../tools";

export const addGetStatusPageTool = ({ service, read, api }: ToolKit) =>
    service.tool(
        read({
            name: "get_status_page",
            description:
                "A status page by its slug: overall status (operational, degraded, outage, maintenance), the state of each monitor by group, open incidents, maintenance windows and the posts written about incidents.",
            input: Schema.Struct({
                slug: Schema.String.check(Schema.isMaxLength(63)).annotate({
                    description: "The page's slug, from the status page address",
                }),
            }),
            execute: ({ input, orgId }) => api.getStatusPage(orgId, input.slug),
        }),
    );
