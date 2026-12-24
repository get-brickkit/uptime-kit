import { Effect, Schema } from "effect";
import { asc, eq } from "drizzle-orm";
import { member } from "../tables/member.table";
import { organization } from "../tables/organization.table";
import { Actor } from "../actor";
import type { Kit } from "../kit";

export const addWorkspace = ({ service, db }: Kit) =>
    service.action({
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
        }),
        execute: function* () {
            const { user: me, org } = yield* Actor;
            const orgs = yield* Effect.promise((): Promise<{ id: string; name: string }[]> =>
                db
                    .select({ id: organization.id, name: organization.name })
                    .from(member)
                    .innerJoin(organization, eq(organization.id, member.organizationId))
                    .where(eq(member.userId, me.id))
                    .orderBy(asc(member.createdAt)),
            );
            return { userId: me.id, org: orgs.find((o) => o.id === org.id)!, role: org.role, orgs };
        },
    });
