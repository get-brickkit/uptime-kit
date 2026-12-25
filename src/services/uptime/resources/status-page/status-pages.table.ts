import { isNotNull } from "drizzle-orm";
import { boolean, jsonb, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { id, ms, org, now } from "../../columns";
import type { EmailUpdates, Group, PageTheme } from "../../../../schema";

export const statusPages = pgTable(
    "status_pages",
    {
        id: id(),
        orgId: org(),
        slug: text("slug").notNull().unique(),
        title: text("title").notNull(),
        description: text("description").notNull().default(""),
        groups: jsonb("groups")
            .$type<Group[]>()
            .notNull()
            .$defaultFn(() => []),
        domain: text("domain"),
        domainToken: text("domain_token"),
        domainVerifiedAt: ms("domain_verified_at"),
        logoUrl: text("logo_url").notNull().default(""),
        footer: text("footer").notNull().default(""),
        customCss: text("custom_css").notNull().default(""),
        theme: text("theme").$type<PageTheme>().notNull().default("auto"),
        design: text("design").notNull().default("signal"),
        brandColor: text("brand_color").notNull().default(""),
        brandUp: boolean("brand_up").notNull().default(false),
        corners: text("corners").notNull().default("default"),
        width: text("width").notNull().default("default"),
        history: text("history").notNull().default("default"),
        headerUrl: text("header_url").notNull().default(""),
        showCertExpiry: boolean("show_cert_expiry").notNull().default(false),
        noindex: boolean("noindex").notNull().default(false),
        passwordHash: text("password_hash"),
        locked: boolean("locked").notNull().default(false),
        emailUpdates: text("email_updates").$type<EmailUpdates>().notNull().default("off"),
        createdAt: now("created_at"),
    },
    (t) => [
        uniqueIndex("pages_by_verified_domain").on(t.domain).where(isNotNull(t.domainVerifiedAt)),
    ],
);
