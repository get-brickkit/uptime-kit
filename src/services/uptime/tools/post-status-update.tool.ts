import { Schema } from "effect";
import { oneOf, type ToolKit } from "../../../tools";

export const addPostStatusUpdateTool = ({ service, write, writes }: ToolKit) =>
    service.tool(
        write({
            name: "post_status_update",
            description:
                "Write a note on a status page about an incident or maintenance, shown to its readers. Post again with resolved true when it is over.",
            input: Schema.Struct({
                slug: Schema.String.check(Schema.isMaxLength(63)).annotate({
                    description: "The page's slug",
                }),
                title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
                body: Schema.optional(Schema.String.check(Schema.isMaxLength(5000))),
                severity: Schema.optional(oneOf(["info", "minor", "major", "critical"])),
                resolved: Schema.optional(Schema.Boolean),
            }),
            execute: async ({ input, call }) => ({
                ok: true,
                ...(await writes.pages.post(call, input.slug, {
                    title: input.title,
                    body: input.body ?? "",
                    severity: input.severity ?? "info",
                    resolved: input.resolved ?? false,
                })),
            }),
        }),
    );
