/**
 * The alerts an Alertmanager monitor holds. Everything that takes `tx` runs while the monitor's row is locked,
 * so two calls at once for one monitor take turns.
 */
import { and, asc, eq, inArray, isNotNull, isNull, lte, ne, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
    cut,
    keptLabels,
    matchLabels,
    nextAlert,
    parseMatchers,
    type Alert,
    type Verdict,
} from "./alertmanager";
import { monitorAlerts } from "./services/uptime/tables/monitor-alerts.table";

const HOUR_MS = 3_600_000;
/** Beyond this many per monitor, the ones that do not fire or do not match are forgotten first. */
export const MAX_TRACKED = 5000;
export const MAX_NOTE = 600;
/** How long a firing notice that followed a resolved one waits for a newer resolved, before it counts. */
export const HOLD_MS = 5000;

type Held = { id: string; orgId: string; matchers: string };
type Row = typeof monitorAlerts.$inferSelect;

// Saved matchers were checked on the way in.
const matchersOf = (text: string) => {
    const parsed = parseMatchers(text);
    return typeof parsed === "string" ? [] : parsed;
};

export const matchCall = (m: Held, alerts: readonly Alert[]): Promise<Verdict> =>
    matchLabels(
        matchersOf(m.matchers),
        alerts.map((a) => a.labels),
    );

const own = (m: Held) => and(eq(monitorAlerts.monitorId, m.id), eq(monitorAlerts.orgId, m.orgId));

// What a row is marked with when its matchers did not all answer: never the matchers themselves, so it is asked again.
const answeredBy = (m: Held, settled: boolean) => (settled ? m.matchers : `?${m.matchers}`);

export type Rematched = { ids: string[]; matches: boolean; matchedBy: string }[];

/**
 * New verdicts for what was matched under other matchers. It only reads: a regex may take a while, so this runs
 * before the lock, and `storeVerdicts` writes under it once the matchers are known to be still the same.
 */
export async function rematch(db: any, m: Held): Promise<Rematched> {
    const stale = (await db
        .select({ id: monitorAlerts.id, labels: monitorAlerts.labels })
        .from(monitorAlerts)
        .where(and(own(m), ne(monitorAlerts.matchedBy, m.matchers)))) as Pick<
        Row,
        "id" | "labels"
    >[];
    const { matches, settled } = await matchLabels(
        matchersOf(m.matchers),
        stale.map((r) => r.labels),
    );
    return [true, false].map((wanted) => ({
        ids: stale.filter((_, i) => matches[i] === wanted).map((r) => r.id),
        matches: wanted,
        matchedBy: answeredBy(m, settled),
    }));
}

export const storeVerdicts = (tx: any, m: Held, verdicts: Rematched) =>
    Effect.gen(function* () {
        for (const { ids, matches, matchedBy } of verdicts)
            if (ids.length > 0)
                yield* (
                    tx
                        .update(monitorAlerts)
                        .set({ matches, matchedBy })
                        // Never over a row that another look has since settled.
                        .where(
                            and(
                                own(m),
                                inArray(monitorAlerts.id, ids),
                                ne(monitorAlerts.matchedBy, m.matchers),
                            ),
                        )
                );
    });

export const applyCall = (
    tx: any,
    m: Held,
    alerts: readonly Alert[],
    { matches, settled }: Verdict,
    now: number,
) =>
    Effect.gen(function* () {
        const idOf = (a: Alert) => `${m.id}:${a.fingerprint}`;
        const first = ["alertname", "severity", ...matchersOf(m.matchers).map((x) => x.name)];
        for (let from = 0; from < alerts.length; from += 500) {
            const batch = alerts.slice(from, from + 500);
            const found = (yield* tx
                .select()
                .from(monitorAlerts)
                .where(and(own(m), inArray(monitorAlerts.id, batch.map(idOf))))) as Row[];
            const known = new Map(found.map((r) => [r.id, r]));
            const rows = batch.flatMap((a, i) => {
                const row = known.get(idOf(a));
                const next = nextAlert(row, a, now);
                // A regex that ran out of time this once does not undo what the same matchers said before.
                const before = !settled && row?.matchedBy === m.matchers ? row : null;
                return next
                    ? [
                          {
                              id: idOf(a),
                              orgId: m.orgId,
                              monitorId: m.id,
                              name: a.name,
                              summary: a.summary,
                              labels: keptLabels(a.labels, first),
                              matches: before ? before.matches : matches[from + i]!,
                              matchedBy: before ? before.matchedBy : answeredBy(m, settled),
                              seenAt: now,
                              ...next,
                          },
                      ]
                    : [];
            });
            if (rows.length === 0) continue;
            const excluded = (column: string) => sql.raw(`excluded.${column}`);
            yield* tx
                .insert(monitorAlerts)
                .values(rows)
                .onConflictDoUpdate({
                    target: monitorAlerts.id,
                    set: {
                        name: excluded("name"),
                        summary: excluded("summary"),
                        labels: excluded("labels"),
                        matches: excluded("matches"),
                        matchedBy: excluded("matched_by"),
                        startsAt: excluded("starts_at"),
                        endsAt: excluded("ends_at"),
                        resolvedAt: excluded("resolved_at"),
                        sentEndsAt: excluded("sent_ends_at"),
                        seenAt: excluded("seen_at"),
                    },
                });
        }
        yield* tx.execute(sql`
            delete from ${monitorAlerts} where ${monitorAlerts.id} in (
                select ${monitorAlerts.id} from ${monitorAlerts} where ${own(m)}
                order by (${monitorAlerts.endsAt} is null and ${monitorAlerts.matches}) desc,
                    ${monitorAlerts.seenAt} desc
                offset ${MAX_TRACKED}
            )
        `);
    });

// Resolved, then said to fire again: see `nextAlert`. Its `seenAt` is when the firing notice came.
const held = (m: Held) =>
    and(own(m), isNotNull(monitorAlerts.endsAt), isNull(monitorAlerts.resolvedAt));

/**
 * Held alerts that no newer resolved notice followed are firing. Returns when the next one still held will be
 * ready, or null when none waits.
 */
export const openHeld = (tx: any, m: Held, now: number) =>
    Effect.gen(function* () {
        yield* (
            tx
                .update(monitorAlerts)
                // It starts after the resolved notice already heard, so that a repeat of that one does not end it.
                .set({
                    startsAt: sql`least(greatest(${monitorAlerts.startsAt}, ${monitorAlerts.endsAt} + 1), ${now}::bigint)`,
                    endsAt: null,
                })
                .where(and(held(m), lte(monitorAlerts.seenAt, now - HOLD_MS)))
        );
        const [next] = (yield* tx
            .select({ seenAt: monitorAlerts.seenAt })
            .from(monitorAlerts)
            .where(held(m))
            .orderBy(asc(monitorAlerts.seenAt))
            .limit(1)) as Pick<Row, "seenAt">[];
        return next ? next.seenAt + HOLD_MS : null;
    });

/** Forgets firing alerts that have not been repeated in time, and names the ones that counted. */
export const dropSilent = (tx: any, m: Held & { alertExpiryHours: number }, now: number) =>
    Effect.gen(function* () {
        const dropped = (yield* tx
            .delete(monitorAlerts)
            .where(
                and(
                    own(m),
                    isNull(monitorAlerts.endsAt),
                    lte(monitorAlerts.seenAt, now - m.alertExpiryHours * HOUR_MS),
                ),
            )
            .returning({ name: monitorAlerts.name, matches: monitorAlerts.matches })) as Pick<
            Row,
            "name" | "matches"
        >[];
        return [...new Set(dropped.filter((r) => r.matches).map((r) => r.name))];
    });

export const firingAlerts = (tx: any, m: Held) =>
    tx
        .select({ name: monitorAlerts.name, summary: monitorAlerts.summary })
        .from(monitorAlerts)
        .where(and(own(m), isNull(monitorAlerts.endsAt), eq(monitorAlerts.matches, true)))
        .orderBy(asc(monitorAlerts.startsAt), asc(monitorAlerts.name)) as Effect.Effect<
        Pick<Row, "name" | "summary">[],
        Error
    >;

export const droppedNote = (names: readonly string[], hours: number) => {
    const rest = names.length > 5 ? ` and ${names.length - 5} more` : "";
    const after = `${hours} ${hours === 1 ? "hour" : "hours"}`;
    return cut(
        `Dropped after ${after} without a repeat or a resolved notice: ${names.slice(0, 5).join(", ")}${rest}`,
        MAX_NOTE,
    );
};
