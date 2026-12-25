import * as Brick from "@brickkit/core";
import { and, eq, isNotNull } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { SETTINGS_ID } from "../../mail";
import type { PAGE_THEMES } from "../../schema";
import { Actor } from "./actor";
import { Db, Settings } from "./context";
import { channels } from "./resources/channel/channels.table";
import { statusPages } from "./resources/status-page/status-pages.table";
import type { LookSettings } from "../../../web/shared/designs";
import { instanceSettings } from "./tables/instance-settings.table";

export const pageForDomain = (domain: string) =>
    Effect.gen(function* () {
        const db = yield* Db;
        return yield* Effect.promise(async () => {
            const [row] = await db
                .select({ slug: statusPages.slug })
                .from(statusPages)
                .where(
                    and(eq(statusPages.domain, domain), isNotNull(statusPages.domainVerifiedAt)),
                );
            return (row?.slug as string | undefined) ?? null;
        });
    });

export const ownPage = (id: string, org: string) =>
    Effect.gen(function* () {
        const db = yield* Db;
        return yield* Effect.promise(async () => {
            const [row] = await db
                .select()
                .from(statusPages)
                .where(and(eq(statusPages.id, id), eq(statusPages.orgId, org)));
            return row as typeof statusPages.$inferSelect | undefined;
        });
    });

export const isAdmin = (role: string) =>
    role.split(",").some((r) => r === "owner" || r === "admin");

export const mailAdmin = Effect.gen(function* () {
    const { edition } = yield* Settings;
    if (edition !== "self-hosted") return yield* new Brick.NotFound({ message: "Not found" });
    if (!isAdmin((yield* Actor).org.role))
        return yield* new Brick.Forbidden({
            message: "Only an owner or admin can change the mail server",
        });
});

export const locationAdmin = Effect.gen(function* () {
    const { org } = yield* Actor;
    if (!isAdmin(org.role))
        return yield* new Brick.Forbidden({
            message: "Only an owner or admin can change locations",
        });
    return org.id;
});

/** A channel id that may be saved on this team's location: one of its own, or none. */
export const ownChannel = (id: string | null | undefined, org: string) =>
    Effect.gen(function* () {
        if (!id) return null;
        const db = yield* Db;
        const found = yield* Effect.promise((): Promise<unknown[]> =>
            db
                .select({ id: channels.id })
                .from(channels)
                .where(and(eq(channels.id, id), eq(channels.orgId, org))),
        );
        if (found.length === 0)
            return yield* new Brick.BadRequest({ message: "Unknown notification channel" });
        return id;
    });

export const SmtpView = Schema.Struct({
    host: Schema.String,
    port: Schema.Int,
    secure: Schema.Boolean,
    user: Schema.String,
    hasPassword: Schema.Boolean,
    from: Schema.String,
    updatedAt: Schema.NullOr(Schema.Number),
});

export const readSmtp = () =>
    Effect.gen(function* () {
        const db = yield* Db;
        return yield* Effect.promise(async (): Promise<typeof SmtpView.Type> => {
            const [row] = await db
                .select()
                .from(instanceSettings)
                .where(eq(instanceSettings.id, SETTINGS_ID));
            return {
                host: row?.smtpHost ?? "",
                port: row?.smtpPort ?? 587,
                secure: row?.smtpSecure ?? false,
                user: row?.smtpUser ?? "",
                hasPassword: Boolean(row?.smtpPasswordEnc),
                from: row?.mailFrom ?? "",
                updatedAt: row?.updatedAt ?? null,
            };
        });
    });

export const lockRow = (slug: string) =>
    Effect.gen(function* () {
        const db = yield* Db;
        return yield* Effect.promise(async () => {
            const [row] = await db
                .select({
                    id: statusPages.id,
                    title: statusPages.title,
                    logoUrl: statusPages.logoUrl,
                    footer: statusPages.footer,
                    customCss: statusPages.customCss,
                    theme: statusPages.theme,
                    design: statusPages.design,
                    brandColor: statusPages.brandColor,
                    brandUp: statusPages.brandUp,
                    corners: statusPages.corners,
                    width: statusPages.width,
                    history: statusPages.history,
                    headerUrl: statusPages.headerUrl,
                    passwordHash: statusPages.passwordHash,
                })
                .from(statusPages)
                .where(eq(statusPages.slug, slug));
            return row as
                | (LookSettings & {
                      id: string;
                      title: string;
                      logoUrl: string;
                      footer: string;
                      customCss: string;
                      theme: (typeof PAGE_THEMES)[number];
                      passwordHash: string | null;
                  })
                | undefined;
        });
    });
