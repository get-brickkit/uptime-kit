import { Context } from "effect";
import type { Auth as BetterAuth } from "../../auth";
import type { createChecks } from "../../check";
import type { TxtLookup } from "../../domains";
import type { Importer as ImportApi } from "../../import";
import type { makePace } from "../../pace";
import type { createQueries } from "../../queries";
import type { createReadApi } from "../../api";
import type { Sso } from "../../sso";
import type { Net } from "../../ssrf";
import type { createWriteApi } from "../../writes";

export const EDITIONS = ["cloud", "self-hosted"] as const;
export type Edition = (typeof EDITIONS)[number];

// Brick's own `ctx.db` (and a CRUD hook's `tx`) runs queries as Effects. The app's code and Better Auth
// await their queries, so they share a promise-based Drizzle client on a pool of their own.
export class Db extends Context.Service<Db, any>()("uptime/Db") {}

export class Auth extends Context.Service<Auth, BetterAuth>()("uptime/Auth") {}

export class Settings extends Context.Service<
    Settings,
    {
        readonly edition: Edition;
        readonly databaseUrl: string;
        readonly baseURL: string;
        readonly appHost: string;
        readonly secret: string;
        readonly sso: Sso;
    }
>()("uptime/Settings") {}

export class Network extends Context.Service<
    Network,
    { readonly net: Net; readonly txt: TxtLookup }
>()("uptime/Network") {}

export class Smtp extends Context.Service<
    Smtp,
    {
        /** A mail server is set, maybe with a mistake that sending will name. */
        readonly configured: () => Promise<boolean>;
        /** Nothing is missing from the settings, so mail can be offered. */
        readonly ready: () => Promise<boolean>;
        readonly invalidate: () => void;
    }
>()("uptime/Smtp") {}

export class Queries extends Context.Service<Queries, ReturnType<typeof createQueries>>()(
    "uptime/Queries",
) {}

export class Checks extends Context.Service<Checks, ReturnType<typeof createChecks>>()(
    "uptime/Checks",
) {}

export class Importer extends Context.Service<Importer, ImportApi>()("uptime/Importer") {}

export class Reads extends Context.Service<Reads, ReturnType<typeof createReadApi>>()(
    "uptime/Reads",
) {}

export class Writes extends Context.Service<Writes, ReturnType<typeof createWriteApi>>()(
    "uptime/Writes",
) {}

export class Pace extends Context.Service<Pace, ReturnType<typeof makePace>>()("uptime/Pace") {}
