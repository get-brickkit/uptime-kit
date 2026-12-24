import { Schema } from "effect";
import { id, writing, type ToolKit } from "../../../tools";

export const addPauseMonitorTool = ({ service, write, writes }: ToolKit) =>
    service.tool(
        write({
            name: "pause_monitor",
            description: "Pause a monitor (no checks, no alerts) or resume it.",
            input: Schema.Struct({
                id: id("A monitor id from list_monitors"),
                paused: Schema.optional(
                    Schema.Boolean.annotate({
                        description: "true pauses (the default), false resumes",
                    }),
                ),
            }),
            annotations: { ...writing, idempotentHint: true },
            execute: async ({ input, call }) => {
                const paused = input.paused ?? true;
                await writes.monitor.update(call, input.id, { paused });
                return { ok: true, id: input.id, paused };
            },
        }),
    );
