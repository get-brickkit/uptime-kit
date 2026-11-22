import { boolean, index, integer, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * The tables Better Auth keeps accounts in, as its Drizzle adapter expects them
 * (the shape `auth generate` writes for Postgres, as in `examples/pages` of the
 * Brick repository). `organization.id` is the `orgId` of everything a team creates.
 */
export const user = pgTable("user", {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    email: text("email").notNull().unique(),
    emailVerified: boolean("email_verified").default(false).notNull(),
    image: text("image"),
    createdAt: timestamp("created_at").notNull(),
    updatedAt: timestamp("updated_at")
        .$onUpdate(() => new Date())
        .notNull(),
});

export const session = pgTable(
    "session",
    {
        id: text("id").primaryKey(),
        expiresAt: timestamp("expires_at").notNull(),
        token: text("token").notNull().unique(),
        createdAt: timestamp("created_at").notNull(),
        updatedAt: timestamp("updated_at")
            .$onUpdate(() => new Date())
            .notNull(),
        ipAddress: text("ip_address"),
        userAgent: text("user_agent"),
        userId: text("user_id")
            .notNull()
            .references(() => user.id, { onDelete: "cascade" }),
        activeOrganizationId: text("active_organization_id"),
    },
    (table) => [index("session_userId_idx").on(table.userId)],
);

export const account = pgTable(
    "account",
    {
        id: text("id").primaryKey(),
        accountId: text("account_id").notNull(),
        providerId: text("provider_id").notNull(),
        userId: text("user_id")
            .notNull()
            .references(() => user.id, { onDelete: "cascade" }),
        accessToken: text("access_token"),
        refreshToken: text("refresh_token"),
        idToken: text("id_token"),
        accessTokenExpiresAt: timestamp("access_token_expires_at"),
        refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
        scope: text("scope"),
        password: text("password"),
        createdAt: timestamp("created_at").notNull(),
        updatedAt: timestamp("updated_at")
            .$onUpdate(() => new Date())
            .notNull(),
    },
    (table) => [index("account_userId_idx").on(table.userId)],
);

export const verification = pgTable(
    "verification",
    {
        id: text("id").primaryKey(),
        identifier: text("identifier").notNull(),
        value: text("value").notNull(),
        expiresAt: timestamp("expires_at").notNull(),
        createdAt: timestamp("created_at").notNull(),
        updatedAt: timestamp("updated_at")
            .$onUpdate(() => new Date())
            .notNull(),
    },
    (table) => [index("verification_identifier_idx").on(table.identifier)],
);

/** A person's passkeys, as the `@better-auth/passkey` plugin expects them. */
export const passkey = pgTable(
    "passkey",
    {
        id: text("id").primaryKey(),
        name: text("name"),
        publicKey: text("public_key").notNull(),
        userId: text("user_id")
            .notNull()
            .references(() => user.id, { onDelete: "cascade" }),
        credentialID: text("credential_id").notNull(),
        counter: integer("counter").notNull(),
        deviceType: text("device_type").notNull(),
        backedUp: boolean("backed_up").notNull(),
        transports: text("transports"),
        createdAt: timestamp("created_at"),
        aaguid: text("aaguid"),
    },
    (table) => [
        index("passkey_userId_idx").on(table.userId),
        index("passkey_credentialID_idx").on(table.credentialID),
    ],
);

/** The `organization` plugin's tables (no teams, no dynamic roles: built-in owner, admin and member only). */
export const organization = pgTable(
    "organization",
    {
        id: text("id").primaryKey(),
        name: text("name").notNull(),
        slug: text("slug").notNull().unique(),
        logo: text("logo"),
        createdAt: timestamp("created_at").notNull(),
        metadata: text("metadata"),
    },
    (table) => [index("organization_slug_idx").on(table.slug)],
);

export const member = pgTable(
    "member",
    {
        id: text("id").primaryKey(),
        organizationId: text("organization_id")
            .notNull()
            .references(() => organization.id, { onDelete: "cascade" }),
        userId: text("user_id")
            .notNull()
            .references(() => user.id, { onDelete: "cascade" }),
        role: text("role").default("member").notNull(),
        createdAt: timestamp("created_at").notNull(),
    },
    (table) => [
        index("member_organizationId_idx").on(table.organizationId),
        index("member_userId_idx").on(table.userId),
    ],
);

export const invitation = pgTable(
    "invitation",
    {
        id: text("id").primaryKey(),
        organizationId: text("organization_id")
            .notNull()
            .references(() => organization.id, { onDelete: "cascade" }),
        email: text("email").notNull(),
        role: text("role"),
        status: text("status").default("pending").notNull(),
        expiresAt: timestamp("expires_at").notNull(),
        createdAt: timestamp("created_at").defaultNow().notNull(),
        inviterId: text("inviter_id")
            .notNull()
            .references(() => user.id, { onDelete: "cascade" }),
    },
    (table) => [
        index("invitation_organizationId_idx").on(table.organizationId),
        index("invitation_email_idx").on(table.email),
    ],
);

/** The `@better-auth/api-key` plugin tables: one row per key, owned by an organization (`reference_id`). `key` is the hash; the secret is never stored. */
export const apikey = pgTable(
    "apikey",
    {
        id: text("id").primaryKey(),
        configId: text("config_id").notNull().default("default"),
        name: text("name"),
        start: text("start"),
        referenceId: text("reference_id").notNull(),
        prefix: text("prefix"),
        key: text("key").notNull(),
        refillInterval: integer("refill_interval"),
        refillAmount: integer("refill_amount"),
        lastRefillAt: timestamp("last_refill_at"),
        enabled: boolean("enabled").default(true),
        rateLimitEnabled: boolean("rate_limit_enabled").default(true),
        rateLimitTimeWindow: integer("rate_limit_time_window"),
        rateLimitMax: integer("rate_limit_max"),
        requestCount: integer("request_count").default(0),
        remaining: integer("remaining"),
        lastRequest: timestamp("last_request"),
        expiresAt: timestamp("expires_at"),
        createdAt: timestamp("created_at").notNull(),
        updatedAt: timestamp("updated_at").notNull(),
        permissions: text("permissions"),
        metadata: text("metadata"),
    },
    (table) => [
        index("apikey_config_id_idx").on(table.configId),
        index("apikey_reference_id_idx").on(table.referenceId),
        index("apikey_key_idx").on(table.key),
    ],
);

/** The `jwt` plugin signing keys, and the OAuth provider tables (clients, tokens, consents) that `@better-auth/mcp` builds on. */
export const jwks = pgTable("jwks", {
    id: text("id").primaryKey(),
    publicKey: text("public_key").notNull(),
    privateKey: text("private_key").notNull(),
    createdAt: timestamp("created_at").notNull(),
    expiresAt: timestamp("expires_at"),
    alg: text("alg"),
    crv: text("crv"),
});

export const oauthClient = pgTable(
    "oauth_client",
    {
        id: text("id").primaryKey(),
        clientId: text("client_id").unique().notNull(),
        clientSecret: text("client_secret"),
        clientDiscoveryId: text("client_discovery_id"),
        disabled: boolean("disabled").default(false),
        skipConsent: boolean("skip_consent"),
        enableEndSession: boolean("enable_end_session"),
        subjectType: text("subject_type"),
        scopes: text("scopes").array(),
        clientCredentialsScopes: text("client_credentials_scopes").array().default([]),
        userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
        createdAt: timestamp("created_at"),
        updatedAt: timestamp("updated_at"),
        name: text("name"),
        uri: text("uri"),
        icon: text("icon"),
        contacts: text("contacts").array(),
        tos: text("tos"),
        policy: text("policy"),
        softwareId: text("software_id"),
        softwareVersion: text("software_version"),
        softwareStatement: text("software_statement"),
        redirectUris: text("redirect_uris").array().notNull(),
        postLogoutRedirectUris: text("post_logout_redirect_uris").array(),
        backchannelLogoutUri: text("backchannel_logout_uri"),
        backchannelLogoutSessionRequired: boolean("backchannel_logout_session_required"),
        tokenEndpointAuthMethod: text("token_endpoint_auth_method"),
        applicationType: text("application_type"),
        jwks: text("jwks"),
        jwksUri: text("jwks_uri"),
        grantTypes: text("grant_types").array(),
        responseTypes: text("response_types").array(),
        requirePKCE: boolean("require_p_k_c_e"),
        dpopBoundAccessTokens: boolean("dpop_bound_access_tokens").default(false),
        referenceId: text("reference_id"),
        metadata: jsonb("metadata"),
    },
    (table) => [index("oauth_client_user_id_idx").on(table.userId)],
);

export const oauthResource = pgTable("oauth_resource", {
    id: text("id").primaryKey(),
    identifier: text("identifier").unique().notNull(),
    name: text("name").notNull(),
    accessTokenTtl: integer("access_token_ttl"),
    refreshTokenTtl: integer("refresh_token_ttl"),
    signingAlgorithm: text("signing_algorithm"),
    signingKeyId: text("signing_key_id"),
    allowedScopes: text("allowed_scopes").array(),
    customClaims: jsonb("custom_claims"),
    dpopBoundAccessTokensRequired: boolean("dpop_bound_access_tokens_required").default(false),
    disabled: boolean("disabled").default(false),
    createdAt: timestamp("created_at"),
    updatedAt: timestamp("updated_at"),
    policyVersion: integer("policy_version").default(1),
    metadata: jsonb("metadata"),
});

export const oauthClientResource = pgTable(
    "oauth_client_resource",
    {
        id: text("id").primaryKey(),
        clientId: text("client_id")
            .notNull()
            .references(() => oauthClient.clientId, { onDelete: "cascade" }),
        resourceId: text("resource_id")
            .notNull()
            .references(() => oauthResource.identifier, { onDelete: "cascade" }),
        metadata: jsonb("metadata"),
        createdAt: timestamp("created_at"),
    },
    (table) => [
        index("oauth_client_resource_client_id_idx").on(table.clientId),
        index("oauth_client_resource_resource_id_idx").on(table.resourceId),
    ],
);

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

export const oauthAccessToken = pgTable(
    "oauth_access_token",
    {
        id: text("id").primaryKey(),
        token: text("token").unique().notNull(),
        clientId: text("client_id")
            .notNull()
            .references(() => oauthClient.clientId, { onDelete: "cascade" }),
        sessionId: text("session_id").references(() => session.id, { onDelete: "set null" }),
        userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
        referenceId: text("reference_id"),
        authorizationCodeId: text("authorization_code_id"),
        resources: text("resources").array(),
        requestedUserInfoClaims: text("requested_user_info_claims").array(),
        refreshId: text("refresh_id").references(() => oauthRefreshToken.id, {
            onDelete: "cascade",
        }),
        expiresAt: timestamp("expires_at").notNull(),
        createdAt: timestamp("created_at").notNull(),
        revoked: timestamp("revoked"),
        confirmation: jsonb("confirmation"),
        scopes: text("scopes").array().notNull(),
    },
    (table) => [
        index("oauth_access_token_client_id_idx").on(table.clientId),
        index("oauth_access_token_session_id_idx").on(table.sessionId),
        index("oauth_access_token_user_id_idx").on(table.userId),
        index("oauth_access_token_authorization_code_id_idx").on(table.authorizationCodeId),
        index("oauth_access_token_refresh_id_idx").on(table.refreshId),
    ],
);

export const oauthConsent = pgTable(
    "oauth_consent",
    {
        id: text("id").primaryKey(),
        clientId: text("client_id")
            .notNull()
            .references(() => oauthClient.clientId, { onDelete: "cascade" }),
        userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
        referenceId: text("reference_id"),
        resources: text("resources").array(),
        requestedUserInfoClaims: text("requested_user_info_claims").array(),
        scopes: text("scopes").array().notNull(),
        createdAt: timestamp("created_at").notNull(),
        updatedAt: timestamp("updated_at").notNull(),
    },
    (table) => [
        index("oauth_consent_client_id_idx").on(table.clientId),
        index("oauth_consent_user_id_idx").on(table.userId),
    ],
);

export const oauthClientAssertion = pgTable("oauth_client_assertion", {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at").notNull(),
});
