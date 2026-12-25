import { Schema } from "effect";
import * as Brick from "@brickkit/core";
import { Probe } from "../../../probe";
import { refusalOf, STATUS_LABEL, verdict } from "../../../status-page";
import { PAGE_KINDS } from "../../../../web/shared/status-page";
import { Actor } from "../actor";
import { uptime } from "../uptime.service";

const LOOK_MS = 10_000;

export const PageView = Schema.Struct({
    kind: Schema.String,
    name: Schema.String,
    url: Schema.String,
    /** What a monitor of the whole page would say now, or null when it would be up. */
    problem: Schema.NullOr(Schema.String),
    components: Schema.Array(
        Schema.Struct({
            id: Schema.String,
            name: Schema.String,
            group: Schema.String,
            status: Schema.String,
        }),
    ),
});

export const lookAtStatusPage = uptime.action({
    name: "lookAtStatusPage",
    description:
        "Whether Wakebird can follow the public status page at an address, and the components it lists. Nothing is saved.",
    input: Schema.Struct({
        url: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)),
    }),
    output: PageView,
    rateLimit: { per: "actor", max: 30, windowMs: 60_000 },
    execute: function* ({ input }) {
        const team = (yield* Actor).org.id;
        const probe = yield* Probe;
        const look = yield* probe.statusPage({
            team,
            url: input.url,
            timeoutMs: LOOK_MS,
            again: true,
        });
        if ("error" in look) return yield* new Brick.BadRequest({ message: refusalOf(look.error) });
        const { kind, name, url, parts } = look.page;
        return {
            kind: PAGE_KINDS[kind],
            name,
            url,
            problem: verdict(look.page, { components: [], degradedIsDown: false }),
            components: parts.map((p) => ({
                id: p.id,
                name: p.name,
                group: p.group,
                status: STATUS_LABEL[p.status],
            })),
        };
    },
});
