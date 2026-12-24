import * as Brick from "@brickkit/core";
import { Effect } from "effect";
import type { Call } from "../../writes";
import { Actor, type Caller } from "./actor";
import { uptime } from "./uptime.service";

export const callAs = (from: string, caller: Caller) =>
    Effect.gen(function* () {
        const run = Effect.runPromiseWith(yield* Effect.context<never>());
        const actions: any = Brick.useService(uptime, { from });
        const call: Call = (name, args) =>
            run(
                name
                    .split(".")
                    .reduce(
                        (o, key) => o[key],
                        actions,
                    )(args)
                    .pipe(Effect.provideService(Actor, caller)),
            );
        return call;
    });
