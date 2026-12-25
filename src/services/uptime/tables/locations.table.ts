import { index, integer, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { id, ms, org, now } from "../columns";

export const locations = pgTable(
    "locations",
    {
        id: id(),
        orgId: org(),
        name: text("name").notNull(),
        /** Null on the row that only renames the built-in location. */
        tokenHash: text("token_hash"),
        /** Told when it goes offline; else the owners get mail. */
        channelId: text("channel_id"),
        protocol: integer("protocol"),
        lastSeenAt: ms("last_seen_at"),
        offlineSince: ms("offline_since"),
        createdAt: now("created_at"),
    },
    (t) => [
        index("locations_by_org").on(t.orgId),
        uniqueIndex("locations_by_token").on(t.tokenHash),
    ],
);
