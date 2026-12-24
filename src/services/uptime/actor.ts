import { Context } from "effect";

export type Caller = {
    user: { id: string; write?: boolean };
    org: { id: string; role: string };
};
export class Actor extends Context.Service<Actor, Caller>()("uptime/Actor") {}

export const mcpCallers = new WeakMap<Request, Caller>();
