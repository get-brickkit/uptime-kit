import { index, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { user } from "./user.table";
import { session } from "./session.table";
import { oauthClient } from "./oauth-client.table";

export const oauthRefreshToken = pgTable(
    "oauth_refresh_token",
    {
        id: text("id").primaryKey(),
        token: text("token").unique().notNull(),
        clientId: text("client_id")
            .notNull()
            .references(() => oauthClient.clientId, { onDelete: "cascade" }),
        sessionId: text("session_id").references(() => session.id, { onDelete: "set null" }),
        userId: text("user_id")
            .notNull()
            .references(() => user.id, { onDelete: "cascade" }),
        referenceId: text("reference_id"),
        authorizationCodeId: text("authorization_code_id"),
        resources: text("resources").array(),
        requestedUserInfoClaims: text("requested_user_info_claims").array(),
        expiresAt: timestamp("expires_at").notNull(),
        createdAt: timestamp("created_at").notNull(),
        revoked: timestamp("revoked"),
        rotatedAt: timestamp("rotated_at"),
        rotationReplayResponse: text("rotation_replay_response"),
        rotationReplayExpiresAt: timestamp("rotation_replay_expires_at"),
        authTime: timestamp("auth_time"),
        confirmation: jsonb("confirmation"),
        scopes: text("scopes").array().notNull(),
    },
    (table) => [
        index("oauth_refresh_token_client_id_idx").on(table.clientId),
        index("oauth_refresh_token_session_id_idx").on(table.sessionId),
        index("oauth_refresh_token_user_id_idx").on(table.userId),
        index("oauth_refresh_token_authorization_code_id_idx").on(table.authorizationCodeId),
    ],
);
