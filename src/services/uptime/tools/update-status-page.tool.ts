import { Schema } from "effect";
import {
    SLUG,
    ids,
    GROUPS,
    PAGE_SETTINGS,
    SERVICES_GROUP,
    writing,
    type ToolKit,
} from "../../../tools";

export const addUpdateStatusPageTool = ({ service, write, writes }: ToolKit) =>
    service.tool(
        write({
            name: "update_status_page",
            description:
                "Change a status page found by its slug. Send only what changes; groups replaces all groups.",
            input: Schema.Struct({
                slug: Schema.String.check(Schema.isMaxLength(63)).annotate({
                    description: "The page's current slug",
                }),
                title: Schema.optional(
                    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
                ),
                newSlug: Schema.optional(
                    Schema.String.check(Schema.isPattern(new RegExp(SLUG))).annotate({
                        description: "Moves the public address",
                    }),
                ),
                description: Schema.optional(Schema.String.check(Schema.isMaxLength(1000))),
                monitorIds: Schema.optional(
                    ids("Shortcut: replace the groups with one group called Services"),
                ),
                groups: GROUPS,
                ...PAGE_SETTINGS,
            }),
            annotations: { ...writing, idempotentHint: true },
            execute: async ({
                input: { slug, newSlug, monitorIds, groups, password, ...rest },
                call,
            }) => ({
                ok: true,
                ...(await writes.pages.update(
                    call,
                    slug,
                    {
                        ...rest,
                        ...(newSlug ? { slug: newSlug } : {}),
                        ...(groups
                            ? { groups }
                            : monitorIds
                              ? { groups: SERVICES_GROUP(monitorIds) }
                              : {}),
                    },
                    password,
                )),
            }),
        }),
    );
