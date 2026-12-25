import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { and, eq } from "drizzle-orm";
import { MAX_CSS_BYTES, MAX_FOOTER, safeCss } from "../../../../pages";
import { EMAIL_UPDATES, PAGE_THEMES } from "../../../../schema";
import { monitors } from "../monitor/monitors.table";
import { statusPages } from "./status-pages.table";
import { CORNERS, DESIGN_IDS, HISTORY, WIDTHS } from "../../../../../web/shared/designs";
import { BrandColor, ImageUrl } from "../../shared";
import { statusPosts } from "../status-post/status-posts.table";
import { statusSubscribers } from "../../tables/status-subscribers.table";
import { Actor } from "../../actor";
import { Settings, Smtp } from "../../context";
import { dropUnset, error, oneOf, SLUG, Ids, inOrg, ownIds } from "../../shared";
import { uptime } from "../../uptime.service";

const monitorIdsOf = (groups: unknown) => [
    ...new Set(((groups ?? []) as { monitorIds: string[] }[]).flatMap((g) => g.monitorIds)),
];

const cleanCss = (data: Record<string, unknown>) => {
    if (typeof data.customCss !== "string") return;
    if (Buffer.byteLength(data.customCss) > MAX_CSS_BYTES)
        error.BAD_REQUEST(`Custom CSS can be ${MAX_CSS_BYTES / 1024} KB at most`);
    data.customCss = safeCss(data.customCss);
};

/** Turning email updates on needs a mail server. A page that already has them on can still be saved without one. */
const needsMail = (wanted: unknown, current: string) =>
    Effect.gen(function* () {
        if (wanted === undefined || wanted === "off" || current !== "off") return;
        const smtp = yield* Smtp;
        if (yield* Effect.promise(() => smtp.ready())) return;
        const { edition } = yield* Settings;
        error.BAD_REQUEST(
            `Email updates need a mail server. ${edition === "self-hosted" ? "Set one up under Settings, Mail" : "Set SMTP_URL and MAIL_FROM on the server"}`,
        );
    });

/** Brick reads `null` as a setting left out, so an update of nothing but nulls arrives here empty. */
const needsChange = (data: Record<string, unknown>) => {
    if (Object.values(data).some((value) => value !== undefined)) return;
    const lists = {
        theme: PAGE_THEMES,
        design: DESIGN_IDS,
        corners: CORNERS,
        width: WIDTHS,
        history: HISTORY,
    };
    error.BAD_REQUEST(
        `Nothing to change. Leave a setting out instead of sending null. ${Object.entries(lists)
            .map(([name, values]) => `${name} is one of: ${values.join(", ")}.`)
            .join(" ")}`,
    );
};

export const statusPage = Brick.crud(uptime, {
    name: "statusPage",
    table: statusPages,
    id: statusPages.id,
    access: inOrg(statusPages),
    fields: {
        id: { read: true, filter: ["eq"] },
        slug: {
            read: true,
            create: true,
            update: true,
            schema: Schema.String.check(Schema.isPattern(new RegExp(SLUG))),
        },
        title: {
            read: true,
            create: true,
            update: true,
            schema: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
        },
        description: {
            read: true,
            create: true,
            update: true,
            schema: Schema.String.check(Schema.isMaxLength(1000)),
        },
        groups: {
            read: true,
            create: true,
            update: true,
            schema: Schema.Array(
                Schema.Struct({
                    name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
                    monitorIds: Ids,
                }),
            ).check(Schema.isMaxLength(50)),
        },
        logoUrl: {
            read: true,
            create: true,
            update: true,
            schema: ImageUrl,
        },
        footer: {
            read: true,
            create: true,
            update: true,
            schema: Schema.String.check(Schema.isMaxLength(MAX_FOOTER)),
        },
        customCss: {
            read: true,
            create: true,
            update: true,
            schema: Schema.String.check(Schema.isMaxLength(MAX_CSS_BYTES)),
        },
        theme: { read: true, create: true, update: true, schema: oneOf(PAGE_THEMES) },
        design: { read: true, create: true, update: true, schema: oneOf(DESIGN_IDS) },
        brandColor: { read: true, create: true, update: true, schema: BrandColor },
        brandUp: { read: true, create: true, update: true },
        corners: { read: true, create: true, update: true, schema: oneOf(CORNERS) },
        width: { read: true, create: true, update: true, schema: oneOf(WIDTHS) },
        history: { read: true, create: true, update: true, schema: oneOf(HISTORY) },
        headerUrl: { read: true, create: true, update: true, schema: ImageUrl },
        showCertExpiry: { read: true, create: true, update: true },
        noindex: { read: true, create: true, update: true },
        emailUpdates: { read: true, create: true, update: true, schema: oneOf(EMAIL_UPDATES) },
        locked: { read: true },
        domain: { read: true },
        domainToken: { read: true },
        domainVerifiedAt: { read: true },
    },
    hooks: {
        beforeCreate: function* ({ data, tx }) {
            const org = (yield* Actor).org.id;
            data.orgId = org;
            const taken: unknown[] = yield* tx
                .select({ id: statusPages.id })
                .from(statusPages)
                .where(eq(statusPages.slug, String(data.slug)));
            if (taken.length) error.CONFLICT("That address is taken");
            if (!(yield* ownIds(tx, monitors, monitorIdsOf(data.groups), org)))
                error.BAD_REQUEST("Unknown monitor");
            cleanCss(data);
            yield* needsMail(data.emailUpdates, "off");
        },
        beforeUpdate: function* ({ id, data, tx }) {
            dropUnset(data);
            const org = (yield* Actor).org.id;
            needsChange(data);
            cleanCss(data);
            if (data.slug !== undefined) {
                const taken = (yield* tx
                    .select({ id: statusPages.id })
                    .from(statusPages)
                    .where(eq(statusPages.slug, String(data.slug)))) as { id: string }[];
                if (taken.some((row) => row.id !== String(id)))
                    error.CONFLICT("That address is taken");
            }
            if (
                data.groups !== undefined &&
                !(yield* ownIds(tx, monitors, monitorIdsOf(data.groups), org))
            )
                error.BAD_REQUEST("Unknown monitor");
            if (data.emailUpdates !== undefined) {
                const [row] = (yield* tx
                    .select({ emailUpdates: statusPages.emailUpdates })
                    .from(statusPages)
                    .where(and(eq(statusPages.id, String(id)), eq(statusPages.orgId, org)))) as {
                    emailUpdates: string;
                }[];
                // A page of another team is refused by the write itself.
                if (row) yield* needsMail(data.emailUpdates, row.emailUpdates);
            }
        },
        afterDelete: function* ({ id, tx }) {
            yield* tx.delete(statusPosts).where(eq(statusPosts.pageId, String(id)));
            yield* tx.delete(statusSubscribers).where(eq(statusSubscribers.pageId, String(id)));
        },
    },
});
