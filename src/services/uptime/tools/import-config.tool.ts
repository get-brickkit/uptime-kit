import { Schema } from "effect";
import { ApiError } from "../../../api";
import { ImportError, SOURCES } from "../../../import";
import { oneOf, type ToolKit } from "../../../tools";
import { previewOf } from "../../../import-plan";

export const addImportConfigTool = ({ service, write, importer }: ToolKit) =>
    service.tool(
        write({
            name: "import_config",
            description:
                "Move to Uptime Kit from Uptime Kuma, Gatus or Checkmate. Pass the file's text: Uptime Kuma's backup JSON (Settings > Backup), a Gatus config.yaml, or Checkmate's monitors export JSON. Monitors, notification channels and (where the file has them) maintenance windows are created; HTTP, TCP, ping, DNS, push and websocket monitors carry over, other kinds are listed as skipped. Monitors already there (same target) are kept. With dryRun true it only returns what would be created, skipped and warned about; ask the person before running it for real. Uptime Kuma's kuma.db (status pages and history) cannot be sent as text: use the Import page.",
            input: Schema.Struct({
                source: oneOf(SOURCES),
                content: Schema.String.check(
                    Schema.isMinLength(1),
                    Schema.isMaxLength(2_000_000),
                ).annotate({ description: "The backup JSON, config YAML or export JSON as text" }),
                dryRun: Schema.optional(
                    Schema.Boolean.annotate({
                        description: "Only preview: create nothing. Default false",
                    }),
                ),
            }),
            perMinute: 5,
            execute: async ({ input, call, orgId }) => {
                try {
                    const plan = await importer.parse({
                        source: input.source,
                        text: input.content,
                    });
                    if (input.dryRun) return { dryRun: true, ...previewOf(plan) };
                    return {
                        dryRun: false,
                        ...(await importer.apply(plan, { call, orgId })),
                    };
                } catch (cause) {
                    if (cause instanceof ImportError)
                        throw new ApiError(400, "bad_request", cause.message);
                    throw cause;
                }
            },
        }),
    );
