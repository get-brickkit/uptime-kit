import { read } from "../../../tools";
import { uptime } from "../uptime.service";

export const listLocationsTool = uptime.tool(
    read({
        name: "list_locations",
        description:
            "List where monitors can be checked from: the server itself and each added location, with whether it is online. Use the ids as locationIds on a monitor. Locations are added in the app, under Settings.",
        execute: ({ api, orgId }) => api.listLocations(orgId),
    }),
);
