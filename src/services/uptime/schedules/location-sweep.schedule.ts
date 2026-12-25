import { Effect } from "effect";
import { Checks } from "../context";
import { uptime } from "../uptime.service";

/** Apart from the sweep of due checks, so a slow probe there does not hold a finished round open. */
export const locationSweep = uptime.schedule({
    name: "location-sweep",
    cron: "*/5 * * * * *",
    catchUp: "skip",
    run: function* () {
        yield* (yield* Checks).rounds.sweep().pipe(Effect.asVoid);
    },
});
