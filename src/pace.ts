/** Of one channel, on this server. */
interface State {
    /** When its latest sends began. */
    begun: number[];
    sending: number;
    /** Nobody may ask it before: it failed or refused, or a message about many has just gone out. */
    quietUntil: number;
    /** A message about many is on its way. */
    speaking: boolean;
    /** Whether anything got through since the server started. */
    works: boolean;
    /** Its first failure or refusal since something got through. */
    troubleSince: number | null;
    /** Failures and refusals since then. Several at the same time count once. */
    troubles: number;
    /** The alerts that have used up a try since then. */
    tried: Set<string>;
    /** Alerts may wait in the outbox. After a start nobody knows. */
    waiting: boolean;
    /** When the alert that was woken for the others comes. */
    leader: number;
    /** The time given to the last one that waits. */
    line: number;
    /** What the channel was set to when it was asked last, as a hash. */
    settings: number | bigint | undefined;
}

/** For programs a little less than the half second between two looks into the outbox, or every other look would be too soon. */
const BEGIN = { people: { most: 5, ms: 3000 }, programs: { most: 20, ms: 400 } };
/** Sends at the same time. A channel that hangs must not fill Brick's slots, so it is asked with care. */
const AT_ONCE = { works: 20, unknown: 5, trouble: 1 };
/** Those that wait are woken. If the server that would do it is gone, they come by themselves after this. */
const FAR_MS = 60_000;
const GAP_MS = 25;
const MOST_LINE_MS = 5 * 60_000;
/** Brick looks for due alerts twice a second. */
const LEADER_LATE_MS = 2000;
const AFTER_MANY_MS = 10_000;
const LEAST_WAIT_MS = 1000;
export const MOST_WAIT_MS = 5 * 60_000;
const MOST_WAIT_AFTER_FAILURE_MS = 60_000;
/** A channel that fails for so long shows it. */
export const SHOW_AFTER_MS = 2 * 60_000;
/** An alert that has waited so long for a channel that fails or refuses is given up. */
export const GIVE_UP_MS = 60 * 60_000;

/**
 * `rejected`: the service takes no such message, which says nothing about the next one. `partly`: of the Apprise URLs,
 * only some that fail were left.
 */
export type Went = "sent" | "failed" | "rejected" | "partly" | { limited: number | undefined };
type Reader = keyof typeof BEGIN;
export interface Trouble {
    /** When the channel may be asked again. */
    until: number;
    /** For an alert that another will wake. */
    far: number;
    /** It has lasted long enough to be shown. */
    show: boolean;
    /** Alerts from before this time have waited long enough. Null: none has. */
    giveUpBefore: number | null;
}
export type Pace = ReturnType<typeof makePace>;

/**
 * Says for each channel when an alert may go to it. One that may not goes back to the outbox. While a channel fails, one
 * at a time asks it, and the others wait for that one.
 */
export const makePace = (clock: () => number = Date.now) => {
    const states = new Map<string, State>();
    const of = (id: string) => {
        let state = states.get(id);
        if (!state) {
            state = {
                begun: [],
                sending: 0,
                quietUntil: 0,
                speaking: false,
                works: false,
                troubleSince: null,
                troubles: 0,
                tried: new Set(),
                waiting: true,
                leader: 0,
                line: 0,
                settings: undefined,
            };
            states.set(id, state);
        }
        return state;
    };
    /** How many may begin now, and when the next one may as far as is known. */
    const room = (s: State, reader: Reader, waited: boolean, now: number) => {
        const { most, ms } = BEGIN[reader];
        // A clock that was set back counts as time that has passed.
        s.begun = s.begun.filter((at) => at <= now && now < at + ms);
        if (s.quietUntil > now + MOST_WAIT_MS) s.quietUntil = now;
        // Of those that waited for people, one goes at a time, so that it finds the others and speaks for them.
        const atOnce =
            s.troubleSince !== null || (waited && reader === "people")
                ? AT_ONCE.trouble
                : s.works
                  ? AT_ONCE.works
                  : AT_ONCE.unknown;
        const free = s.speaking ? 0 : Math.max(0, atOnce - s.sending);
        const at = Math.max(now, s.quietUntil, s.begun.length >= most ? s.begun[0]! + ms : 0);
        return { at, free, now: at > now ? 0 : Math.min(free, most - s.begun.length) };
    };
    const start = (s: State, count: number, now: number) => {
        s.sending += count;
        for (let i = 0; i < count; i++) s.begun.push(now);
    };
    return {
        /** A channel with other settings is another channel: what failed says nothing about it. */
        settings: (id: string, settings: string) => {
            const s = of(id);
            const hash = Bun.hash(settings);
            if (s.settings !== undefined && s.settings !== hash) {
                s.troubleSince = null;
                s.troubles = 0;
                s.quietUntil = 0;
                s.works = false;
                s.tried.clear();
            }
            s.settings = hash;
        },
        /** Null when it may begin now, and then `done` or `cancel` has to follow. Otherwise until when to wait. */
        begin: (id: string, reader: Reader, waited: boolean) => {
            const s = of(id);
            const now = clock();
            const may = room(s, reader, waited, now);
            if (waited) {
                s.leader = 0;
                s.waiting = true;
            }
            if (may.now > 0) {
                start(s, 1, now);
                return null;
            }
            const far = may.at + FAR_MS;
            s.line = Math.min(Math.max(s.line + GAP_MS, far), far + MOST_LINE_MS);
            return {
                /** When the channel may be free. */
                at: Math.max(may.at, now + LEAST_WAIT_MS),
                /** For one that another will wake. */
                far: s.line,
            };
        },
        /** One that has begun takes others along: how many may begin with it. */
        more: (id: string, reader: Reader) => {
            const s = of(id);
            const now = clock();
            s.leader = 0;
            const count = room(s, reader, false, now).now;
            start(s, count, now);
            return count;
        },
        /** One that began has nothing to send. */
        cancel: (id: string) => {
            const s = of(id);
            s.sending--;
            s.begun.pop();
        },
        /** The one that has begun speaks for all that waited. Whoever comes meanwhile waits for the next message. */
        speak: (id: string) => {
            const s = of(id);
            s.speaking = true;
            s.leader = 0;
        },
        /** How a send went, and whether it `spoke` for many. */
        done: (id: string, went: Went, spoke = false): Trouble => {
            const s = of(id);
            const now = clock();
            s.sending--;
            if (spoke) {
                s.speaking = false;
                if (went === "sent") s.quietUntil = Math.max(s.quietUntil, now + AFTER_MANY_MS);
            }
            if (went === "sent") {
                s.works = true;
                s.troubleSince = null;
                s.troubles = 0;
                s.tried.clear();
            } else if (went === "rejected" && s.troubleSince === null)
                s.quietUntil = Math.max(s.quietUntil, now + LEAST_WAIT_MS);
            else if (went !== "partly") {
                s.troubleSince ??= now;
                // A clock that was set back must not make it longer.
                if (s.troubleSince > now) s.troubleSince = now;
                if (now >= s.quietUntil || s.troubles === 0) s.troubles++;
                const growing = LEAST_WAIT_MS * 2 ** (s.troubles - 1);
                const wait =
                    typeof went === "object"
                        ? Math.min(MOST_WAIT_MS, went.limited ?? growing)
                        : Math.min(MOST_WAIT_AFTER_FAILURE_MS, growing);
                s.quietUntil = Math.max(s.quietUntil, now + Math.max(LEAST_WAIT_MS, wait));
            }
            const lasts = s.troubleSince === null ? 0 : now - s.troubleSince;
            return {
                until: s.quietUntil,
                far: Math.max(now, s.quietUntil) + FAR_MS,
                show: lasts >= SHOW_AFTER_MS,
                giveUpBefore: lasts >= GIVE_UP_MS ? now - GIVE_UP_MS : null,
            };
        },
        /** Whether this failure uses up a try of the alert: one for each time that the channel begins to fail. */
        uses: (id: string, alert: string) => {
            const { tried } = of(id);
            const first = !tried.has(alert);
            tried.add(alert);
            return first;
        },
        forget: (id: string, alerts: readonly string[]) => {
            for (const alert of alerts) of(id).tried.delete(alert);
        },
        /** The one that was woken for the others has nothing to say. */
        left: (id: string) => void (of(id).leader = 0),
        /** An alert has gone back to the outbox. */
        waits: (id: string) => void (of(id).waiting = true),
        /** No alert waits there. */
        nobody: (id: string) => {
            const s = of(id);
            s.waiting = false;
            s.leader = 0;
        },
        /** When to wake the next one that waits. Null: nobody waits, or somebody else will do it. */
        next: (id: string, reader: Reader) => {
            const s = of(id);
            const now = clock();
            if (!s.waiting || (s.leader > now - LEADER_LATE_MS && s.leader <= now + MOST_WAIT_MS))
                return null;
            const { at, free } = room(s, reader, true, now);
            if (free === 0) return null;
            s.leader = at;
            return { at, wait: at - now };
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
