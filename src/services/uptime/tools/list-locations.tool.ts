import { read } from "../../../tools";
import { uptime } from "../uptime.service";

export const listLocationsTool = uptime.tool(
    read({
        name: "list_locations",
        description:
            "List where monitors can be checked from: the server itself and each added location, with whether it is online. lastFailure is the last mail to the owners about a location (it went silent, or checks crash there) that did not arrive (when and why), kept until one gets through; a location with a channel of its own keeps it on the channel. Use the ids as locationIds on a monitor. Locations are added in the app, under Settings.",
        execute: ({ api, orgId }) => api.listLocations(orgId),
    }),
);
