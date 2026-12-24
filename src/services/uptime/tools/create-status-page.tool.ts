import { Schema } from "effect";
import { SLUG, ids, GROUPS, PAGE_SETTINGS, SERVICES_GROUP, type ToolKit } from "../../../tools";

export const addCreateStatusPageTool = ({ service, write, writes }: ToolKit) =>
    service.tool(
        write({
            name: "create_status_page",
            description:
                "Publish a status page. Give monitorIds for one group, or groups to arrange several. The slug (the public address) is made from the title when you leave it out. The answer has the public URL.",
            input: Schema.Struct({
                title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
                slug: Schema.optional(
                    Schema.String.check(Schema.isPattern(new RegExp(SLUG))).annotate({
                        description: "Lower case letters, digits and dashes. Unique on the server",
                    }),
                ),
                description: Schema.optional(Schema.String.check(Schema.isMaxLength(1000))),
                monitorIds: Schema.optional(
                    ids("Shortcut: show these monitors in one group called Services"),
                ),
                groups: GROUPS,
                ...PAGE_SETTINGS,
            }),
            execute: async ({ input, call }) => {
                const { monitorIds, groups, password, title, slug, description, ...settings } =
                    input;
                return {
                    ok: true,
                    ...(await writes.pages.create(
                        call,
                        {
                            title,
                            slug,
                            description: description ?? "",
                            groups: groups ?? SERVICES_GROUP(monitorIds ?? []),
                            ...settings,
                        },
                        password,
                    )),
                };
            },
        }),
    );
