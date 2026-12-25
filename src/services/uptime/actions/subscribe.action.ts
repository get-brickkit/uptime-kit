import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { and, eq, isNull, lt, lte, or, sql } from "drizzle-orm";
import { unlocked } from "../../../pages";
import { CONFIRM_MAILS, CONFIRM_TTL_MS, RESEND_MS, normalizeEmail } from "../../../subscribers";
import { statusPages } from "../resources/status-page/status-pages.table";
import { statusSubscribers as s } from "../tables/status-subscribers.table";
import { SLUG } from "../shared";
import { Db, Settings, Smtp } from "../context";
import { database, uptime } from "../uptime.service";

export const subscribe = uptime.action({
    name: "subscribe",
    description:
        "Ask for email updates from a status page. The answer is the same whether or not the address is known; a confirmation link is mailed when one is due.",
    public: true,
    input: Schema.Struct({
        slug: Schema.String.check(Schema.isPattern(new RegExp(SLUG))),
        email: Schema.String.check(Schema.isMaxLength(254)),
        token: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
    }),
    output: Schema.Struct({ ok: Schema.Boolean }),
    // In this order: a visitor over their own limit does not use up the page's.
    rateLimit: [
        { per: "ip", max: 5, windowMs: 10 * 60_000 },
        { per: ({ input }) => `page:${input.slug}`, max: 50, windowMs: 60 * 60_000 },
        {
            per: ({ input }) => `email:${normalizeEmail(input.email) ?? input.email}`,
            max: 5,
            windowMs: 60 * 60_000,
        },
    ],
    execute: function* ({ input }) {
        const db = yield* Db;
        const { secret } = yield* Settings;
        const smtp = yield* Smtp;
        const [page] = (yield* Effect.promise(() =>
            db.select().from(statusPages).where(eq(statusPages.slug, input.slug)),
        )) as (typeof statusPages.$inferSelect)[];
        if (
            !page ||
            page.emailUpdates === "off" ||
            !(yield* Effect.promise(() => smtp.configured()))
        )
            return yield* new Brick.NotFound({ message: "This page takes no subscribers" });
        if (
            page.passwordHash &&
            !unlocked(secret, { id: page.id, passwordHash: page.passwordHash }, input.token)
        )
            return yield* new Brick.Forbidden({ message: "Open the page with its password first" });
        const email = normalizeEmail(input.email);
        if (!email) return yield* new Brick.BadRequest({ message: "That is not an email address" });

        const now = Date.now();
        const expired = now - CONFIRM_TTL_MS;
        yield* Brick.runInTransaction(yield* database.Database, (tx) =>
            Effect.gen(function* () {
                // One statement decides, so two submits at once cannot both send a mail.
                const [due] = yield* tx
                    .insert(s)
                    .values({ orgId: page.orgId, pageId: page.id, email, mailedAt: now })
                    .onConflictDoUpdate({
                        target: [s.pageId, s.email],
                        set: {
                            mailedAt: now,
                            mails: sql`case when ${s.mailedAt} <= ${expired} then 1 else ${s.mails} + 1 end`,
                        },
                        setWhere: and(
                            isNull(s.confirmedAt),
                            lte(s.mailedAt, now - RESEND_MS),
                            or(lt(s.mails, CONFIRM_MAILS), lte(s.mailedAt, expired)),
                        ),
                    })
                    .returning({ id: s.id });
                if (due)
                    yield* Brick.emitEvent(uptime.events.subscriberMail, {
                        subscriberId: due.id,
                        update: null,
                    });
            }),
        );
        return { ok: true };
    },
});
