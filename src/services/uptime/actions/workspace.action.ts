import { Effect, Schema } from "effect";
import { asc, eq } from "drizzle-orm";
import { member } from "../tables/member.table";
import { organization } from "../tables/organization.table";
import { Actor } from "../actor";
import { Db, Smtp } from "../context";
import { uptime } from "../uptime.service";

export const workspace = uptime.action({
    name: "workspace",
    description:
        "The organization the caller works in, their role in it, and the others they belong to",
    method: "GET",
    input: Schema.Struct({}),
    output: Schema.Struct({
        userId: Schema.String,
        org: Schema.Struct({ id: Schema.String, name: Schema.String }),
        role: Schema.String,
        orgs: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
        /** Whether this server can send mail. */
        mail: Schema.Boolean,
    }),
    execute: function* () {
        const db = yield* Db;
        const { user: me, org } = yield* Actor;
        const orgs = yield* Effect.promise((): Promise<{ id: string; name: string }[]> =>
            db
                .select({ id: organization.id, name: organization.name })
                .from(member)
                .innerJoin(organization, eq(organization.id, member.organizationId))
                .where(eq(member.userId, me.id))
                .orderBy(asc(member.createdAt)),
        );
        const smtp = yield* Smtp;
        const mail = yield* Effect.promise(() => smtp.configured());
        const current = orgs.find((o) => o.id === org.id)!;
        return { userId: me.id, org: current, role: org.role, orgs, mail };
    },
});
