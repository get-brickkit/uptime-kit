import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { MAX_DB_BYTES, MAX_TEXT_BYTES, SOURCES, type ImportSource } from "../../../import";
import { Actor } from "../actor";
import { oneOf, refusal } from "../shared";
import type { Kit } from "../kit";

export const addImportPreview = ({ service, importer }: Kit) =>
    service.action({
        name: "importPreview",
        description:
            "Read an Uptime Kuma backup or kuma.db, a Gatus config.yaml or a Checkmate export (or pull it from a Checkmate server) and say what an import would create. Nothing is created yet.",
        input: Schema.Struct({
            source: oneOf(SOURCES),
            file: Schema.optional(Brick.UploadedFile({ maxSize: MAX_DB_BYTES, accept: ["*/*"] })),
            text: Schema.optional(Schema.String.check(Schema.isMaxLength(MAX_TEXT_BYTES))),
            baseUrl: Schema.optional(Schema.String.check(Schema.isMaxLength(2048))),
            email: Schema.optional(Schema.String.check(Schema.isMaxLength(320))),
            password: Schema.optional(Schema.String.check(Schema.isMaxLength(500))),
        }),
        output: Schema.Struct({
            token: Schema.String,
            source: Schema.String,
            counts: Schema.Struct({
                monitors: Schema.Number,
                channels: Schema.Number,
                pages: Schema.Number,
                windows: Schema.Number,
                historyDays: Schema.Number,
            }),
            monitors: Schema.Array(
                Schema.Struct({
                    name: Schema.String,
                    type: Schema.String,
                    target: Schema.String,
                    group: Schema.String,
                }),
            ),
            channels: Schema.Array(Schema.Struct({ name: Schema.String, kind: Schema.String })),
            pages: Schema.Array(
                Schema.Struct({
                    title: Schema.String,
                    groups: Schema.Number,
                    domain: Schema.String,
                }),
            ),
            windows: Schema.Array(Schema.Struct({ title: Schema.String, kind: Schema.String })),
            warnings: Schema.Array(Schema.String),
            skipped: Schema.Array(
                Schema.Struct({ kind: Schema.String, name: Schema.String, reason: Schema.String }),
            ),
        }),
        rateLimit: { per: "actor", max: 10, windowMs: 60_000 },
        execute: function* ({ input }) {
            const org = (yield* Actor).org.id;
            const done = yield* Effect.promise(() =>
                refusal(async () => {
                    const login =
                        input.source === "checkmate" && input.baseUrl && !input.file && !input.text
                            ? {
                                  baseUrl: input.baseUrl,
                                  email: input.email ?? "",
                                  password: input.password ?? "",
                              }
                            : undefined;
                    return importer.preview(org, {
                        source: input.source as ImportSource,
                        text: input.text,
                        bytes: input.file
                            ? new Uint8Array(await input.file.arrayBuffer())
                            : undefined,
                        login,
                    });
                }),
            );
            if (!done.ok) return yield* new Brick.BadRequest({ message: done.message });
            return done.value;
        },
    });
