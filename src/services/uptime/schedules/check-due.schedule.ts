import { Effect } from "effect";
import { Checks } from "../context";
import { uptime } from "../uptime.service";

export const checkDue = uptime.schedule({
    name: "check-due",
    cron: "*/5 * * * * *",
    catchUp: "skip",
    run: function* () {
        yield* (yield* Checks).checkDue().pipe(Effect.asVoid);
    },
});
