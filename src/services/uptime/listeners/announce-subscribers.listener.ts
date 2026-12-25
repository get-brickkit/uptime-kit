import * as Brick from "@brickkit/core";
import { and, eq, inArray, isNotNull, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import { describeDuration } from "../../../notify";
import type { Update } from "../../../subscribers";
import { isUnreadable } from "../../../../web/shared/status-page";
import { incidents } from "../resources/incident/incidents.table";
import { statusPages } from "../resources/status-page/status-pages.table";
import { notificationLog } from "../tables/notification-log.table";
import { statusSubscribers } from "../tables/status-subscribers.table";
import { q } from "../shared";
import { Db } from "../context";
import { database, uptime } from "../uptime.service";

type Post = { pageId: string; title: string; body: string; severity: string; resolved: boolean };
type Change = { row: Post } | { before: Post; after: Post };
type Monitor = {
    orgId: string;
    monitorId: string;
    name: string;
    incidentId: string;
    since: number;
    at: number;
    reason?: string;
};
type Page = typeof statusPages.$inferSelect;

const postUpdate = (change: Change): Update | null => {
    const post = "row" in change ? change.row : change.after;
    const before = "row" in change ? null : change.before;
    const same = (["title", "body", "severity", "resolved"] as const).every(
        (k) => before?.[k] === post[k],
    );
    if (same) return null;
    const what =
        post.resolved && !before?.resolved ? "Resolved" : before ? "Updated" : "New update";
    return { title: `${what}: ${post.title}`, detail: post.body };
};

const { events } = uptime;

/**
 * Turns a status post, or a monitor going down or coming back, into one mail event per confirmed subscriber.
 * The events and a mark for this delivery are written together, so a retry mails nobody twice.
 */
export const announceSubscribers = uptime.listener({
    name: "announce-subscribers",
    on: ["statusPost.create", "statusPost.update", events.monitorDown, events.monitorUp],
    claimTimeout: "5 minutes",
    run: function* (delivery) {
        const db = yield* Db;
        let update: Update | null;
        let pages: Page[];
        if (delivery.name.startsWith("statusPost.")) {
            const change = delivery.payload as Change;
            update = postUpdate(change);
            const { pageId } = "row" in change ? change.row : change.after;
            pages = (yield* q(() =>
                db.select().from(statusPages).where(eq(statusPages.id, pageId)),
            )) as Page[];
            pages = pages.filter((p) => p.emailUpdates !== "off");
        } else {
            const p = delivery.payload as Monitor;
            const down = delivery.name === events.monitorDown.name;
            const incident = (where: SQL | undefined) =>
                q(
                    () =>
                        db
                            .select({ startedAt: incidents.startedAt, reason: incidents.reason })
                            .from(incidents)
                            .where(
                                and(
                                    where,
                                    eq(incidents.monitorId, p.monitorId),
                                    eq(incidents.orgId, p.orgId),
                                ),
                            )
                            .limit(1) as Promise<{ startedAt: number; reason: string }[]>,
                );
            const [own] = down ? [] : yield* incident(eq(incidents.id, p.incidentId));
            // Not being able to read a provider's status page is no news about the provider.
            const reported = !isUnreadable(down ? p.reason : own?.reason);
            if (down && !reported) return;
            // One stretch of being down can be several incidents, each beginning as the one before it ends: an
            // outage, then a page that is silent, then the outage again. Visitors hear of it once.
            let since = reported ? p.since : null;
            for (let start = p.since; ;) {
                const [before] = yield* incident(eq(incidents.resolvedAt, start));
                if (!before || before.startedAt >= start) break;
                start = before.startedAt;
                if (!isUnreadable(before.reason)) since = start;
            }
            if (since === null || (down && since !== p.since)) return;
            const durationMs = p.at - since;
            update = {
                monitorId: p.monitorId,
                ...(down
                    ? { title: `${p.name} is down`, detail: "" }
                    : {
                          title: `${p.name} is back up`,
                          detail: `It was down for ${describeDuration(durationMs)}.`,
                      }),
            };
            pages = (yield* q(() =>
                db
                    .select()
                    .from(statusPages)
                    .where(
                        and(eq(statusPages.orgId, p.orgId), eq(statusPages.emailUpdates, "all")),
                    ),
            )) as Page[];
            pages = pages.filter((page) =>
                page.groups.some((g) => g.monitorIds.includes(p.monitorId)),
            );
        }
        if (update === null || pages.length === 0) return;
        const ids = pages.map((p) => p.id);
        const to = (yield* q(() =>
            db
                .select({ id: statusSubscribers.id })
                .from(statusSubscribers)
                .where(
                    and(
                        inArray(statusSubscribers.pageId, ids),
                        isNotNull(statusSubscribers.confirmedAt),
                    ),
                ),
        )) as { id: string }[];
        if (to.length === 0) return;
        const news = update;
        yield* Brick.runInTransaction(yield* database.Database, (tx) =>
            Effect.gen(function* () {
                const first = yield* tx
                    .insert(notificationLog)
                    .values({
                        id: `announce:${delivery.deliveryId}`,
                        channelId: "subscribers",
                        monitorId: "",
                        event: delivery.name,
                    })
                    .onConflictDoNothing()
                    .returning({ id: notificationLog.id });
                if (first.length === 0) return;
                for (const { id } of to)
                    yield* Brick.emitEvent(events.subscriberMail, {
                        subscriberId: id,
                        update: news,
                    });
            }),
        );
    },
});
