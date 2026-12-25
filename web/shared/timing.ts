import { Schema } from "effect";

const Part = Schema.NullOr(Schema.Number);

/** Where one HTTP check spent its time, in milliseconds. A part that did not happen, or was not seen, is null. */
export const Timing = Schema.Struct({
    dnsMs: Part,
    connectMs: Part,
    tlsMs: Part,
    waitMs: Part,
    downloadMs: Part,
});
export type Timing = typeof Timing.Type;

/** What one point of a day's chart covers. */
export const SAMPLE_MS = 10 * 60_000;

/** In the order they happen. */
export const TIMING_PARTS = [
    ["dnsMs", "DNS"],
    ["connectMs", "Connect"],
    ["tlsMs", "TLS"],
    ["waitMs", "Waiting"],
    ["downloadMs", "Download"],
] as const satisfies readonly (readonly [keyof Timing, string])[];

/** Null when no part is known. Parts are rounded down, so they never add up to more than the total. */
export function timingOf(read: (part: keyof Timing) => number | null | undefined): Timing | null {
    const parts = TIMING_PARTS.map(([part]) => {
        const ms = read(part);
        return [part, ms === null || ms === undefined ? null : Math.floor(ms)] as const;
    });
    return parts.some(([, ms]) => ms !== null) ? (Object.fromEntries(parts) as Timing) : null;
}

const measured = (row: Partial<Timing>) => TIMING_PARTS.some(([part]) => row[part] != null);

/** What a response time is averaged over: the measured checks if there are any, so the parts never add up to more. */
export const averaged = <T extends Partial<Timing>>(rows: readonly T[]): readonly T[] => {
    const some = rows.filter(measured);
    return some.length ? some : rows;
};

export const meanLatency = (rows: readonly (Partial<Timing> & { latencyMs: number })[]): number => {
    const timed = averaged(rows);
    return Math.round(timed.reduce((sum, r) => sum + r.latencyMs, 0) / (timed.length || 1));
};

/** Every part is divided by the number of measured checks, one that lacks the part counting as nothing. */
export const meanTiming = (rows: readonly Partial<Timing>[]): Timing | null => {
    const seen = rows.filter(measured);
    return timingOf((part) =>
        seen.some((r) => r[part] != null)
            ? seen.reduce((sum, r) => sum + (r[part] ?? 0), 0) / seen.length
            : null,
    );
};
