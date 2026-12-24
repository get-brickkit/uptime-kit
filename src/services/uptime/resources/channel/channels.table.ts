import { boolean, jsonb, pgTable, text } from "drizzle-orm/pg-core";
import { id, org, now } from "../../columns";
import type { ChannelConfig, ChannelKind } from "../../../../../web/shared/channel-kinds";

export const channels = pgTable("channels", {
    id: id(),
    orgId: org(),
    name: text("name").notNull(),
    kind: text("kind").$type<ChannelKind>().notNull(),
    config: jsonb("config").$type<ChannelConfig>().notNull().default({}),
    sendOnRecovery: boolean("send_on_recovery").notNull().default(true),
    createdAt: now("created_at"),
});
