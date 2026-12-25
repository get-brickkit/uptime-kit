import { Effect } from "effect";
import { Checks } from "../context";
import { uptime } from "../uptime.service";

/** Every hour: with several locations a day of results is large, and a second day is never shown. */
export const pruneLocations = uptime.schedule({
    name: "prune-locations",
    cron: "23 * * * *",
    run: function* () {
        yield* (yield* Checks).rounds.prune().pipe(Effect.asVoid);
    },
});
