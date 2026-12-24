import { Effect } from "effect";
import { backupDatabase } from "../../../backup";
import type { Kit } from "../kit";

/** One instance runs it, as Brick locks schedules. */
export const addBackupSchedule = ({ service, databaseUrl }: Kit) =>
    service.schedule({
        name: "backup",
        cron: "41 */6 * * *",
        catchUp: "skip",
        run: () => Effect.promise(() => backupDatabase(databaseUrl)),
    });
