import { and, eq, notExists, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { invitation, member } from "./auth-schema";

const has = (roles: SQLWrapper, role: string) =>
    sql`${role} = any(string_to_array(coalesce(${roles}, ''), ','))`;

/**
 * Ends the pending invitations among `which` whose sender could not send them now: removed, gone by themselves, or no
 * longer owner or admin. Only an owner invites an owner.
 */
export const endInvitations = (db: any, which: SQL | undefined): Promise<unknown> =>
    db
        .update(invitation)
        .set({ status: "canceled" })
        .where(
            and(
                eq(invitation.status, "pending"),
                which,
                notExists(
                    db
                        .select({ id: member.id })
                        .from(member)
                        .where(
                            and(
                                eq(member.organizationId, invitation.organizationId),
                                eq(member.userId, invitation.inviterId),
                                or(
                                    has(member.role, "owner"),
                                    and(
                                        has(member.role, "admin"),
                                        sql`not ${has(invitation.role, "owner")}`,
                                    ),
                                ),
                            ),
                        ),
                ),
            ),
        );
