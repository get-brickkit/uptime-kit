import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { Mailer, NotifyFailed } from "../../../notify";
import { pageLink } from "../../../pages";
import { subscriberMail } from "../../../subscribers";
import { monitors } from "../resources/monitor/monitors.table";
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
    // Waits double up to five minutes, so a mail server has about an hour to come back.
    maxAttempts: 20,
    errors: [NotifyFailed],
    // Asking again about a dead address, or sending refused mail again, costs the sender its reputation.
    retry: (e) => (e._tag === "NotifyFailed" && e.permanent ? "dead" : "retry"),
    // Above the longest send: connecting, then about ten answers of up to two minutes each (src/mail.ts).
    claimTimeout: "30 minutes",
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
        // An outage mail can wait through retries: the page or the monitor may have changed since.
        const outage = update?.monitorId;
        if (outage !== undefined) {
            const { page } = found;
            if (page.emailUpdates !== "all") return;
            if (!page.groups.some((g) => g.monitorIds.includes(outage))) return;
            const [monitor] = (yield* q(() =>
                db
                    .select({ id: monitors.id })
                    .from(monitors)
                    .where(and(eq(monitors.id, outage), eq(monitors.orgId, page.orgId))),
            )) as { id: string }[];
            if (!monitor) return;
        }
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
                Effect.catch((e) => {
                    const reason = e.reason.replaceAll(to, "the subscriber");
                    // Retrying would mail a slow server's subscriber again and again.
                    return e.maybeSent
                        ? Effect.logWarning(`Subscriber mail not answered, not resent: ${reason}`)
                        : Effect.fail(new NotifyFailed({ reason, permanent: e.permanent }));
                }),
            );
    },
});
