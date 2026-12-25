import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { Mailer, NotifyFailed } from "../../../notify";
import { pageLink } from "../../../pages";
import { subscriberMail } from "../../../subscribers";
import { statusPages } from "../resources/status-page/status-pages.table";
import { statusSubscribers } from "../tables/status-subscribers.table";
import { q } from "../shared";
import { Db, Settings, Smtp } from "../context";
import { uptime } from "../uptime.service";

/**
 * Sends one mail to one subscriber, so a bad address retries alone. The cap leaves the dispatcher's other
 * slots free: a long list of mails never holds up checks' alerts.
 */
export const mailSubscriber = uptime.listener({
    name: "mail-subscriber",
    on: uptime.events.subscriberMail,
    concurrency: 4,
    run: function* ({ payload: { subscriberId, update } }) {
        const db = yield* Db;
        const [found] = (yield* q(() =>
            db
                .select({ subscriber: statusSubscribers, page: statusPages })
                .from(statusSubscribers)
                .innerJoin(statusPages, eq(statusPages.id, statusSubscribers.pageId))
                .where(eq(statusSubscribers.id, subscriberId)),
        )) as {
            subscriber: typeof statusSubscribers.$inferSelect;
            page: typeof statusPages.$inferSelect;
        }[];
        // Removed, switched off, or (for a confirmation) confirmed since the event was recorded.
        if (!found || found.page.emailUpdates === "off") return;
        if ((found.subscriber.confirmedAt === null) !== (update === null)) return;
        const smtp = yield* Smtp;
        // Without a mail server the mailer would print the address and its links to the log.
        if (!(yield* q(() => smtp.configured()))) return;
        const { secret, baseURL } = yield* Settings;
        const to = found.subscriber.email;
        yield* (yield* Mailer)
            .send(
                subscriberMail({
                    to,
                    id: subscriberId,
                    secret,
                    baseURL,
                    page: {
                        title: found.page.title,
                        link: pageLink(baseURL, found.page),
                        locked: found.page.passwordHash !== null,
                    },
                    update,
                }),
            )
            .pipe(
                Effect.mapError(
                    (e) => new NotifyFailed({ reason: e.reason.replaceAll(to, "the subscriber") }),
                ),
            );
    },
});
