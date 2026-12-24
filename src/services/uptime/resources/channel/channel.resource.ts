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
import { CHANNEL_KINDS } from "../../../../schema";
import { channels } from "./channels.table";
import { refuseTarget } from "../../../../ssrf";
import { Actor } from "../../actor";
import { error, oneOf, inOrg } from "../../shared";
import type { Kit } from "../../kit";

export const addChannelResource = ({ service, net }: Kit) => {
    const channelConfig = async (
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

    return Brick.crud(service, {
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
                schema: Schema.Record(Schema.String, Schema.String).check(
                    Schema.isMaxProperties(20),
                ),
                scrub: ({ value }) => Effect.sync(() => maskConfig((value ?? {}) as ChannelConfig)),
            },
            sendOnRecovery: { read: true, create: true, update: true },
        },
        hooks: {
            beforeCreate: function* ({ data }) {
                data.orgId = (yield* Actor).org.id;
                const made = yield* Effect.promise(() =>
                    channelConfig(data.kind as ChannelKind, data.config),
                );
                if (made.problem !== null) error.BAD_REQUEST(made.problem);
                else data.config = made.config;
            },
            beforeUpdate: function* ({ id, data, tx }) {
                if (data.config === undefined) return;
                const org = (yield* Actor).org.id;
                const [row]: (typeof channels.$inferSelect)[] = yield* tx
                    .select()
                    .from(channels)
                    .where(and(eq(channels.id, String(id)), eq(channels.orgId, org)));
                if (!row) return;
                const made = yield* Effect.promise(() =>
                    channelConfig(row.kind, data.config, row.config),
                );
                if (made.problem !== null) error.BAD_REQUEST(made.problem);
                else data.config = made.config;
            },
        },
    });
};
