import { Effect } from "effect";
import { examine } from "./check";
import { errorMessage } from "./logic";
import { probeLayer } from "./probe";
import {
    MAX_SLOTS,
    PROTOCOL,
    SYNC_PATH,
    type Job,
    type Result,
    type SyncResponse,
} from "./protocol";
import { defaultNet } from "./ssrf";

const REQUEST_TIMEOUT_MS = 15_000;
const UNREACHABLE_MS = 2_000;
/** A refusal that only a person can lift: asked again rarely, so the log stays readable. */
const REFUSED_MS = 30_000;

/**
 * A location: it asks the server for checks, runs them with the server's own probe code, under its own guard for
 * private addresses, and sends back what it saw. No database and no open port.
 */
export async function runWorker(env: Record<string, string | undefined> = process.env) {
    const server = env.WAKEBIRD_SERVER?.replace(/\/+$/, "");
    const token = env.WAKEBIRD_WORKER_TOKEN?.trim();
    if (!server || !token || !/^https?:\/\//.test(server)) {
        console.error(
            "[worker] Set WAKEBIRD_SERVER to the server's https:// address and WAKEBIRD_WORKER_TOKEN to the token from Settings, Locations.",
        );
        process.exit(1);
    }
    const { protocol, hostname } = new URL(server);
    if (protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(hostname))
        console.warn(
            "[worker] The server address is http://: the token and the headers of your monitors travel unencrypted. Use https://.",
        );
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(0));

    const net = defaultNet(env.UPTIME_ALLOW_PRIVATE_TARGETS === "1");
    const probes = probeLayer(net);
    console.log(`[worker] Checking for ${server}`);

    const finished: Result[] = [];
    const broken: string[] = [];
    let running = 0;
    let trouble = "";
    const say = (problem: string) => {
        if (problem !== trouble) console.error(`[worker] ${problem}`);
        trouble = problem;
    };

    const run = async ({ lease, monitor }: Job) => {
        running++;
        try {
            const target = { ...monitor, orgId: "", components: [], degradedIsDown: false };
            const outcome = await Effect.runPromise(examine(target).pipe(Effect.provide(probes)));
            finished.push({ lease, ...outcome, timing: outcome.timing ?? null });
        } catch (cause) {
            console.error("[worker] A check broke:", cause);
            broken.push(lease);
        } finally {
            running--;
        }
    };

    for (;;) {
        const sending = finished.splice(0, MAX_SLOTS);
        const sendingBroken = broken.splice(0, MAX_SLOTS);
        const putBack = () => {
            finished.unshift(...sending);
            broken.unshift(...sendingBroken);
        };
        const slots = MAX_SLOTS - running;
        let waitMs = UNREACHABLE_MS;
        try {
            const response = await fetch(server + SYNC_PATH, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${token}`,
                },
                body: JSON.stringify({
                    protocol: PROTOCOL,
                    slots,
                    results: sending,
                    broken: sendingBroken,
                }),
                redirect: "error",
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
            if (response.ok) {
                const answer = (await response.json()) as SyncResponse;
                if (trouble) console.log("[worker] Connected again");
                trouble = "";
                for (const job of answer.jobs) void run(job);
                // A full answer means there is more waiting.
                waitMs = slots > 0 && answer.jobs.length === slots ? 200 : answer.waitMs;
            } else {
                const body = (await response.json().catch(() => null)) as {
                    message?: string;
                } | null;
                if (response.status >= 500 || response.status === 429) putBack();
                if (response.status === 429) waitMs = 10_000;
                else if (response.status < 500) waitMs = REFUSED_MS;
                say(
                    response.status === 404
                        ? "This server has no locations: upgrade it."
                        : (body?.message ?? `The server answered ${response.status}`),
                );
            }
        } catch (cause) {
            // Kept for the next call. The server ignores a result whose round has closed.
            putBack();
            say(`Cannot reach ${server}: ${errorMessage(cause)}`);
        }
        await Bun.sleep(waitMs);
    }
}
