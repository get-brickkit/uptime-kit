/** How long a location that stopped answering still counts among the locations of a monitor. */
export const VOTE_MS = 10 * 60_000;

/**
 * Who has a vote on a monitor, by location. Null: it answered the last time it was needed. Otherwise the first and
 * the last round it left unanswered since. A location that is not here never answered, and has no vote yet.
 */
export type Votes = Record<string, { since: number; last: number } | null>;

/**
 * The votes after a round, and the locations whose missing answer still counts. Silence is time between rounds, so
 * the time a server was off is not in it, nor is a round that was open while it was off.
 */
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
        const missed = before[id] ?? null;
        const now =
            roundAt < bootedAt
                ? missed
                : {
                      since:
                          missed === null
                              ? roundAt
                              : missed.last < bootedAt
                                ? missed.since + roundAt - missed.last
                                : missed.since,
                      last: roundAt,
                  };
        votes[id] = now;
        if (now === null || now.last - now.since < VOTE_MS) silent.push(id);
    }
    return { votes, silent };
}
