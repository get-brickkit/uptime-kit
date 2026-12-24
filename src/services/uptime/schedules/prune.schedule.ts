import { Checks } from "../context";
import { uptime } from "../uptime.service";

export const prune = uptime.schedule({
    name: "prune",
    cron: "17 3 * * *",
    run: function* () {
        yield* (yield* Checks).prune();
    },
});
