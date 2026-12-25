import type { LocationRule } from "../web/shared/locations";
import type { Outcome } from "./check";
import { combine } from "./logic";

/** How long a location that stopped answering still counts among the locations of a monitor. */
export const VOTE_MS = 10 * 60_000;
/** How long too few answers may keep a monitor undecided. */
export const UNDECIDED_MS = 20 * 60_000;
/** Undecided rounds come at most this far apart. In a longer pause nobody was asked. */
const GAP_MS = 2 * 60_000;

/**
 * Who has a vote on a monitor, by location. Null: it answered the last time it was needed. Otherwise the last round
 * it left unanswered, and for how long it has. A location that is not here never answered, and has no vote yet.
 */
export type Votes = Record<string, { silentMs: number; last: number } | null>;

/** The time from one round to the next in which locations were asked: none while the server was off. */
const askedMs = (last: number, roundAt: number, bootedAt: number) =>
    last < bootedAt ? 0 : Math.min(Math.max(roundAt - last, 0), GAP_MS);

/** The votes after a round, and the locations whose missing answer still counts. */
export function countVotes(
    locationIds: readonly string[],
    before: Votes,
    answered: ReadonlySet<string>,
    roundAt: number,
    bootedAt: number,
): { votes: Votes; silent: string[] } {
    const votes: Votes = {};
    const silent: string[] = [];
    for (const id of locationIds) {
        if (answered.has(id)) {
            votes[id] = null;
            continue;
        }
        if (!Object.hasOwn(before, id)) continue;
        const missed = before[id];
        const silentMs = missed ? missed.silentMs + askedMs(missed.last, roundAt, bootedAt) : 0;
        votes[id] = { silentMs, last: roundAt };
        if (silentMs < VOTE_MS) silent.push(id);
    }
    return { votes, silent };
}

/**
 * The verdict of a round, if there is one. After 20 minutes with too few answers the ones that are there decide,
 * until every location with a vote answers again or enough of them say that the monitor is up.
 */
export function decide(
    m: { locationRule: LocationRule; undecidedAt: number | null; undecidedMs: number },
    reports: readonly { name: string; outcome: Outcome }[],
    silent: readonly string[],
    roundAt: number,
    bootedAt: number,
): { outcome: Outcome | null; undecidedAt: number | null; undecidedMs: number } {
    const { undecidedAt } = m;
    let { undecidedMs } = m;
    if (reports.length === 0) return { outcome: null, undecidedAt, undecidedMs };
    const outcome = combine(m.locationRule, reports, silent);
    if (outcome) {
        if (outcome.ok || silent.length === 0) undecidedMs = 0;
        return { outcome, undecidedAt: null, undecidedMs };
    }
    if (undecidedAt !== null) undecidedMs += askedMs(undecidedAt, roundAt, bootedAt);
    if (undecidedMs < UNDECIDED_MS) return { outcome: null, undecidedAt: roundAt, undecidedMs };
    const capped = combine(m.locationRule, reports);
    // After an "up", a later round that only the server answers must not decide "down" alone.
    return { outcome: capped, undecidedAt: null, undecidedMs: capped?.ok ? 0 : undecidedMs };
}
