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

/** Each part averaged over the checks that have it. */
export const meanTiming = (rows: readonly Partial<Timing>[]): Timing | null =>
    timingOf((part) => {
        const seen = rows.flatMap((r) => r[part] ?? []);
        return seen.length ? seen.reduce((a, b) => a + b, 0) / seen.length : null;
    });
