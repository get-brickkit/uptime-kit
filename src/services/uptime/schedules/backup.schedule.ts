import { Effect } from "effect";
import { backupDatabase, backupsOn } from "../../../backup";
import { Settings } from "../context";
import { uptime } from "../uptime.service";

/** One instance runs it, as Brick locks schedules. Only a server with backups set up in its environment has it. */
export const backup = backupsOn()
    ? uptime.schedule({
          name: "backup",
          cron: "41 */6 * * *",
          catchUp: "skip",
          run: function* () {
              const { databaseUrl } = yield* Settings;
              yield* Effect.promise(() => backupDatabase(databaseUrl));
          },
      })
    : undefined;
