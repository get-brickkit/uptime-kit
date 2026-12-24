import type { Kit } from "../kit";

export const addPruneSchedule = ({ service, checking }: Kit) =>
    service.schedule({
        name: "prune",
        cron: "17 3 * * *",
        run: () => checking.prune(),
    });
