import { Effect } from "effect";
import type { Kit } from "../kit";

export const addCheckDueSchedule = ({ service, run, checking }: Kit) =>
    service.schedule({
        name: "check-due",
        cron: "*/5 * * * * *",
        catchUp: "skip",
        run: () => run(checking.checkDue().pipe(Effect.asVoid)),
    });
