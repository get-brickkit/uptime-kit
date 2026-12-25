import { Schema } from "effect";
import { Timing } from "../web/shared/timing";
import type { Target } from "./check";

/**
 * What a worker and the server say to each other. Raise it when a job or a result changes shape, or a check type
 * is added: a worker of another number is told to upgrade, and is given no work.
 */
export const PROTOCOL = 1;
export const SYNC_PATH = "/api/worker/sync";
export const TOKEN_PREFIX = "wbw_";
export const MAX_SLOTS = 64;

const Int = (min: number, max: number) =>
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(min), Schema.isLessThanOrEqualTo(max));

const Lease = Schema.String.check(Schema.isPattern(/^[0-9a-f-]{36}$/));

export const Result = Schema.Struct({
    lease: Lease,
    ok: Schema.Boolean,
    status: Schema.NullOr(Int(0, 999)),
    latencyMs: Int(0, 3_600_000),
    certDaysLeft: Schema.NullOr(Schema.Int),
    error: Schema.NullOr(Schema.String),
    timing: Schema.NullOr(Timing),
});
export type Result = typeof Result.Type;

export const SyncRequest = Schema.Struct({
    protocol: Schema.Int,
    slots: Int(0, MAX_SLOTS),
    /** Each is read as a `Result` on its own. */
    results: Schema.Array(Schema.Unknown).check(Schema.isMaxLength(MAX_SLOTS)),
    /**
     * The leases whose check crashed in the worker. Not a kind of `Result`: a server of 0.2.0 would count it as down.
     * Optional, as servers and workers up to 0.2.1 do not know it. Why it crashed stays in the worker's log.
     */
    broken: Schema.optional(Schema.Array(Lease).check(Schema.isMaxLength(MAX_SLOTS))),
});

/** What only the server uses: it reads the status page of a provider itself. */
type ServerOnly = "orgId" | "components" | "degradedIsDown";

export interface Job {
    lease: string;
    monitor: Omit<Target, ServerOnly>;
}

export interface SyncResponse {
    jobs: Job[];
    waitMs: number;
}

/** The command that starts a location. It holds the token, so it is shown once. */
export const workerCommand = (server: string, token: string) =>
    [
        "docker run -d --name wakebird-location --restart unless-stopped",
        "-e WAKEBIRD_ROLE=worker",
        `-e WAKEBIRD_SERVER=${server}`,
        `-e WAKEBIRD_WORKER_TOKEN=${token}`,
        "ghcr.io/get-brickkit/wakebird:latest",
    ].join(" \\\n  ");
