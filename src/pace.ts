import { Clock, Deferred, Effect } from "effect";

const PACE = 20;
const PACE_MS = 500;

/**
 * At most 20 alerts begin in half a second, on each server. Brick hands out waiting events as fast as they are done, but a chat
 * service that limits its calls refuses most of a burst, and an alert that is refused eight times is lost. Of 100 at
 * once, on a webhook that takes 5 in 2 seconds, 50 to 70 arrive at this pace, 40 at 25 and 35 without one.
 */
export const makePace = () => {
    const begun: number[] = [];
    const stopped = Deferred.makeUnsafe<void>();
    let stopping = false;
    /** Whether the alert may begin. After `stop` none may, also one that was waiting. */
    const turn: Effect.Effect<boolean> = Effect.flatMap(Clock.currentTimeMillis, (now) => {
        if (stopping) return Effect.succeed(false);
        // A clock that was set back counts as time that has passed.
        while (begun.length > 0 && (now >= begun[0]! + PACE_MS || now < begun[0]!)) begun.shift();
        if (begun.length >= PACE)
            return Effect.andThen(
                Effect.raceFirst(Effect.sleep(begun[0]! + PACE_MS - now), Deferred.await(stopped)),
                turn,
            );
        begun.push(now);
        return Effect.succeed(true);
    });
    const stop = () => {
        stopping = true;
        Deferred.doneUnsafe(stopped, Effect.void);
    };
    return { turn, stop };
};
