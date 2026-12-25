import { LOGO_PATTERN } from "../../pages";
import { HEX_PATTERN } from "../../../web/shared/color";
import * as Brick from "@brickkit/core";
import { and, eq, inArray } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { ApiError } from "../../api";
import { ImportError } from "../../import-plan";
import { channels } from "./resources/channel/channels.table";
import { monitors } from "./resources/monitor/monitors.table";
import { Actor } from "./actor";

export const oneOf = (values: readonly string[]) =>
    Schema.Literals(values).annotate({ message: `Expected one of: ${values.join(", ")}` });

export const BrandColor = Schema.String.check(
    Schema.isPattern(new RegExp(HEX_PATTERN), {
        expected: "a hex colour such as #0f766e, or an empty string for none",
    }),
);
export const ImageUrl = Schema.String.check(
    Schema.isPattern(new RegExp(LOGO_PATTERN), {
        expected: "an https address of an image, or an empty string for none",
    }),
    Schema.isMaxLength(2000),
);

export const SLUG = "^[a-z0-9][a-z0-9-]{0,62}$";
export const HOST = /^[A-Za-z0-9.:\-[\]]{1,253}$/;
export const Ids = Schema.Array(Schema.String).check(Schema.isMaxLength(100));

const refuse =
    (code: string, status: number) =>
    (message: string): never => {
        throw new Brick.BrickError({ code, status, message });
    };
export const error = {
    BAD_REQUEST: refuse("BAD_REQUEST", 400),
    FORBIDDEN: refuse("FORBIDDEN", 403),
    NOT_FOUND: refuse("NOT_FOUND", 404),
    CONFLICT: refuse("CONFLICT", 409),
};

export const inOrg = (table: { orgId: any }) => ({
    guard: () => Effect.void,
    scope: function* ({ operation }: { operation: string }) {
        return operation === "create" ? undefined : eq(table.orgId, (yield* Actor).org.id);
    },
});

export const ownIds = (
    tx: any,
    table: typeof monitors | typeof channels,
    ids: unknown,
    orgId: string,
) =>
    Effect.gen(function* () {
        const list = [...new Set((ids ?? []) as string[])];
        if (list.length === 0) return true;
        const rows: unknown[] = yield* tx
            .select({ id: table.id })
            .from(table)
            .where(and(inArray(table.id, list), eq(table.orgId, orgId)));
        return rows.length === list.length;
    });

/** For a hook of `crud()` where a field takes another type than its column holds, and the hook turns one into the other. */
export type Hook = { id: unknown; data: Record<string, unknown>; tx: any };

/**
 * Brick hands a `null` that a field does not take to the hooks as `undefined`, and an update of nothing else fails in
 * the database. Without the key Brick answers 400 itself.
 */
export const dropUnset = (data: Record<string, unknown>) => {
    for (const key of Object.keys(data)) if (data[key] === undefined) delete data[key];
};

export const refusal = async <A>(run: () => Promise<A>) =>
    run().then(
        (value) => ({ ok: true as const, value }),
        (cause) => {
            if (cause instanceof ImportError || cause instanceof ApiError)
                return { ok: false as const, message: cause.message };
            throw cause;
        },
    );

export const q = <A>(go: () => PromiseLike<A>) => Effect.tryPromise(go);
