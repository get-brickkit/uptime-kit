/** Of one channel, on this server. */
interface State {
    /** When its latest sends began. */
    begun: number[];
    sending: number;
    /** The service asked for silence, or a message about many has just gone out. */
    quietUntil: number;
    /** A message about many is on its way. */
    speaking: boolean;
    refusals: number;
    /** How its last send went. A channel that hangs must not fill Brick's slots, so it is asked with care. */
    last: "sent" | "failed" | null;
    /** The time given to the last one in the line. */
    line: number;
}

const BEGIN = { people: { most: 5, ms: 3000 }, programs: { most: 20, ms: 500 } };
/** Sends at the same time, by how the last one went. */
const AT_ONCE = { sent: 20, unknown: 5, failed: 1 };
/** The first in the line speaks for the others, so they come after it. */
const HEAD_START_MS = 2000;
const GAP_MS = 25;
const MOST_LINE_MS = 30_000;
const LOOK_AGAIN_MS = 500;
const AFTER_MANY_MS = 10_000;
const LEAST_WAIT_MS = 1000;
export const MOST_WAIT_MS = 5 * 60_000;

export type Went = "sent" | "failed" | { limited: number | undefined };

/** Says for each channel when an alert may go to it. An alert that may not goes back to the outbox until then. */
export const makePace = () => {
    const states = new Map<string, State>();
    const of = (id: string) => {
        let state = states.get(id);
        if (!state) {
            state = {
                begun: [],
                sending: 0,
                quietUntil: 0,
                speaking: false,
                refusals: 0,
                last: null,
                line: 0,
            };
            states.set(id, state);
        }
        return state;
    };
    return {
        /**
         * Null when it may begin now, and then `done` has to follow. Otherwise when to ask again. Of the alerts that
         * have `waited` for people, one goes at a time, so that it finds the others and speaks for them.
         */
        begin: (
            id: string,
            reader: keyof typeof BEGIN,
            waited: boolean,
            now: number,
        ): number | null => {
            const s = of(id);
            const { most, ms } = BEGIN[reader];
            // A clock that was set back counts as time that has passed.
            s.begun = s.begun.filter((at) => at <= now && now < at + ms);
            if (s.quietUntil > now + MOST_WAIT_MS) s.quietUntil = now;
            const alone = waited && reader === "people";
            const full = s.speaking || s.sending >= (alone ? 1 : AT_ONCE[s.last ?? "unknown"]);
            if (now >= s.quietUntil && !full && s.begun.length < most) {
                s.begun.push(now);
                s.sending++;
                return null;
            }
            const free = Math.max(
                s.quietUntil,
                full ? now + LOOK_AGAIN_MS : 0,
                s.begun.length >= most ? s.begun[0]! + ms : 0,
            );
            if (s.line < free || s.line > now + MOST_WAIT_MS + MOST_LINE_MS) {
                s.line = free + (reader === "people" ? HEAD_START_MS : 0);
                return free;
            }
            s.line = Math.min(s.line + GAP_MS, free + MOST_LINE_MS);
            return s.line;
        },
        /** The one that has begun speaks for all that waited. Whoever comes meanwhile waits for the next message. */
        many: (id: string) => {
            const s = of(id);
            s.speaking = true;
            s.line = 0;
        },
        /** How a send went, and whether it `spoke` for many. After a refusal, when the next one may begin. */
        done: (id: string, went: Went, now: number, spoke = false): number => {
            const s = of(id);
            s.sending--;
            if (spoke) {
                s.speaking = false;
                if (went === "sent") s.quietUntil = Math.max(s.quietUntil, now + AFTER_MANY_MS);
            }
            if (typeof went !== "object") s.last = went;
            if (typeof went === "object") {
                // Several that were on their way together are refused together, and count once.
                if (now >= s.quietUntil || s.refusals === 0) s.refusals++;
                const wait = went.limited ?? LEAST_WAIT_MS * 2 ** (s.refusals - 1);
                const until = now + Math.min(MOST_WAIT_MS, Math.max(LEAST_WAIT_MS, wait));
                s.quietUntil = Math.max(s.quietUntil, until);
            } else if (went === "sent") s.refusals = 0;
            return s.quietUntil;
        },
    };
};

/**
 * How long a 429 asks to wait, in ms: `Retry-After` in seconds or as a date, or what Discord, Telegram and Matrix say in
 * the body. Undefined when it does not say. The caller limits it.
 */
export function retryAfter(header: string | undefined, body: string, now: number) {
    const seconds = (value: unknown) =>
        (typeof value === "number" || (typeof value === "string" && value.trim() !== "")) &&
        Number(value) >= 0 &&
        Number.isFinite(Number(value))
            ? Number(value) * 1000
            : undefined;
    const said = seconds(header);
    if (said !== undefined) return said;
    // "-5" would be a date too.
    const date = header && /[a-z]/i.test(header) ? Date.parse(header) : NaN;
    if (!Number.isNaN(date)) return Math.max(0, date - now);
    try {
        const answer = JSON.parse(body);
        return (
            seconds(answer?.retry_after) ??
            seconds(answer?.parameters?.retry_after) ??
            seconds(answer?.retry_after_ms / 1000)
        );
    } catch {
        return undefined;
    }
}
