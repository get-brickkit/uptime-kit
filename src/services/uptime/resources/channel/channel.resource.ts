import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { and, eq } from "drizzle-orm";
import {
    addressesOf,
    maskConfig,
    normalizeConfig,
    type ChannelConfig,
    type ChannelKind,
} from "../../../../channels";
import { LastFailure } from "../../../../last-failure";
import { CHANNEL_KINDS } from "../../../../schema";
import { channels } from "./channels.table";
import { refuseTarget, type Net } from "../../../../ssrf";
import { Actor } from "../../actor";
import { dropUnset, error, oneOf, inOrg, type Hook } from "../../shared";
import { Network } from "../../context";
import { uptime } from "../../uptime.service";

export const channelConfig = async (
    net: Net,
    kind: ChannelKind,
    input: unknown,
    keep: ChannelConfig = {},
): Promise<{ config: ChannelConfig; problem: null } | { config: null; problem: string }> => {
    const made = normalizeConfig(kind, (input ?? {}) as Record<string, unknown>, keep);
    if (made.problem !== null) return made;
    for (const address of addressesOf(kind, made.config)) {
        let host = "";
        try {
            host = new URL(address).hostname;
        } catch {}
        const problem = await refuseTarget(net, host, address, ["https:", "http:"]);
        if (problem) return { config: null, problem };
    }
    return made;
};

export const channel = Brick.crud(uptime, {
    name: "channel",
    table: channels,
    id: channels.id,
    access: inOrg(channels),
    fields: {
        id: { read: true, filter: ["eq"] },
        name: {
            read: true,
            create: true,
            update: true,
            schema: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
        },
        kind: { read: true, create: true, schema: oneOf(CHANNEL_KINDS) },
        config: {
            read: true,
            create: true,
            update: true,
            schema: Schema.Record(Schema.String, Schema.NullOr(Schema.String)).check(
                Schema.isMaxProperties(20),
            ),
            scrub: ({ value }) => Effect.sync(() => maskConfig((value ?? {}) as ChannelConfig)),
        },
        sendOnRecovery: { read: true, create: true, update: true },
        lastFailure: { read: true, schema: Schema.NullOr(LastFailure) },
    },
    hooks: {
        beforeCreate: function* ({ data }: Omit<Hook, "id">) {
            data.orgId = (yield* Actor).org.id;
            const { net } = yield* Network;
            const made = yield* Effect.promise(() =>
                channelConfig(net, data.kind as ChannelKind, data.config),
            );
            if (made.problem !== null) error.BAD_REQUEST(made.problem);
            else data.config = made.config;
        },
        beforeUpdate: function* ({ id, data, tx }: Hook) {
            dropUnset(data);
            if (data.config === undefined) return;
            const org = (yield* Actor).org.id;
            const [row]: (typeof channels.$inferSelect)[] = yield* tx
                .select()
                .from(channels)
                .where(and(eq(channels.id, String(id)), eq(channels.orgId, org)));
            if (!row) return;
            const { net } = yield* Network;
            const made = yield* Effect.promise(() =>
                channelConfig(net, row.kind, data.config, row.config),
            );
            if (made.problem !== null) error.BAD_REQUEST(made.problem);
            else data.config = made.config;
        },
    },
});
