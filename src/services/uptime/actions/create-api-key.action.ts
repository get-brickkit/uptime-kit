import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { Actor } from "../actor";
import { oneOf } from "../shared";
import type { Kit } from "../kit";

export const addCreateApiKey = ({ service, auth }: Kit) =>
    service.action({
        name: "createApiKey",
        description:
            "Make an API key for the organization. Only the server can grant write access, so the page asks here, not Better Auth.",
        input: Schema.Struct({
            name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(60)),
            access: oneOf(["read", "write"]),
            expiresInDays: Schema.optional(
                Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(365)),
            ),
        }),
        output: Schema.Struct({
            id: Schema.String,
            name: Schema.String,
            key: Schema.String,
            start: Schema.NullOr(Schema.String),
        }),
        execute: function* ({ input }) {
            const { user: me, org } = yield* Actor;
            const made: any = yield* Effect.tryPromise({
                try: () =>
                    auth.api.createApiKey({
                        body: {
                            name: input.name,
                            organizationId: org.id,
                            userId: me.id,
                            ...(input.expiresInDays
                                ? { expiresIn: input.expiresInDays * 86_400 }
                                : {}),
                            permissions: {
                                monitors: input.access === "write" ? ["read", "write"] : ["read"],
                            },
                        },
                    }),
                catch: (cause) => cause,
            }).pipe(
                Effect.catch((cause: any) =>
                    Effect.fail<Brick.Forbidden | Brick.BadRequest>(
                        cause?.statusCode === 403 || cause?.status === "FORBIDDEN"
                            ? new Brick.Forbidden({
                                  message: "Only an owner or admin can make API keys",
                              })
                            : new Brick.BadRequest({
                                  message: String(cause?.message ?? "The key could not be made"),
                              }),
                    ),
                ),
            );
            return {
                id: String(made.id),
                name: String(made.name ?? input.name),
                key: String(made.key),
                start: (made.start ?? null) as string | null,
            };
        },
    });
