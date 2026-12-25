import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import * as z from "zod";
import type { Auth } from "./auth";
import { account, member, organization, user } from "./auth-schema";
import { setupLink } from "./services/uptime/tables/setup-link.table";

/** One at a time across processes: the setup link and the first account are only written under this lock. */
const locked = <T>(db: any, run: (tx: any) => Promise<T>): Promise<T> =>
    db.transaction(async (tx: any) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext('wakebird:first-account'))`);
        return run(tx);
    });

export const hasUser = async (db: any): Promise<boolean> =>
    (await db.select({ id: user.id }).from(user).limit(1)).length > 0;

export function teamSlug(name: string) {
    const base = name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
    return `${base || "team"}-${randomBytes(4).toString("hex")}`;
}

export const linkDigest = (token: string) => createHash("sha256").update(token).digest("hex");

async function digestOpens(db: any, digest: string): Promise<boolean> {
    const [row] = await db.select().from(setupLink);
    return (
        row !== undefined &&
        timingSafeEqual(Buffer.from(row.tokenHash, "hex"), Buffer.from(digest, "hex"))
    );
}

export const linkOpens = (db: any, token: string) => digestOpens(db, linkDigest(token));

/** While there is no account, replaces the setup link and prints it. Afterwards it only forgets the old one. */
export async function issueSetupLink(
    db: any,
    baseURL: string,
    log: (line: string) => void = console.log,
): Promise<void> {
    await locked(db, async (tx) => {
        await tx.delete(setupLink);
        if (await hasUser(tx)) return;
        const token = randomBytes(32).toString("base64url");
        await tx.insert(setupLink).values({ id: "setup", tokenHash: linkDigest(token) });
        // Printed before the lock is let go: with several processes the last printed link is the one that works.
        log(
            `[uptime] No account yet. Create the first one at ${baseURL.replace(/\/+$/, "")}/setup#${token}`,
        );
    });
}

// The email check sign-in makes, so no account is made that cannot sign in.
export const isEmail = (email: string) => z.email().safeParse(email).success;
export const isPassword = (password: string) => password.length >= 8 && password.length <= 128;

/**
 * The first account, its team and the membership, in one transaction: a crash leaves none of them.
 * With a `link` (the digest of a setup link), only the current setup link may do it.
 * Without a `password` the address is one a sign-in provider has verified.
 */
export async function createOwner(
    auth: Auth,
    db: any,
    input: { email: string; password?: string; name: string; team: string },
    link?: string,
): Promise<"created" | "exists" | "bad-link"> {
    const password =
        input.password === undefined
            ? undefined
            : await (await auth.$context).password.hash(input.password);
    return locked(db, async (tx) => {
        if (await hasUser(tx)) return "exists";
        if (link !== undefined && !(await digestOpens(tx, link))) return "bad-link";
        const createdAt = new Date();
        const userId = crypto.randomUUID();
        const organizationId = crypto.randomUUID();
        await tx.insert(user).values({
            id: userId,
            name: input.name,
            email: input.email.toLowerCase(),
            emailVerified: password === undefined,
            createdAt,
            updatedAt: createdAt,
        });
        if (password !== undefined)
            await tx.insert(account).values({
                id: crypto.randomUUID(),
                accountId: userId,
                providerId: "credential",
                userId,
                password,
                createdAt,
                updatedAt: createdAt,
            });
        await tx.insert(organization).values({
            id: organizationId,
            name: input.team,
            slug: teamSlug(input.team),
            createdAt,
        });
        await tx
            .insert(member)
            .values({ id: crypto.randomUUID(), organizationId, userId, role: "owner", createdAt });
        await tx.delete(setupLink);
        return "created";
    });
}

export async function bootstrapAdmin(
    auth: Auth,
    db: any,
    env: Record<string, string | undefined> = process.env,
): Promise<"exists" | "created" | "missing"> {
    if (await hasUser(db)) return "exists";
    const email = env.ADMIN_EMAIL?.trim().toLowerCase() ?? "";
    const password = env.ADMIN_PASSWORD ?? "";
    if (!isEmail(email) || !isPassword(password)) {
        if (email || password)
            console.warn(
                "[uptime] ADMIN_EMAIL and ADMIN_PASSWORD were not used: the email must be an address and the password 8 to 128 characters.",
            );
        return "missing";
    }
    const made = await createOwner(auth, db, {
        email,
        password,
        name: email.split("@")[0]!,
        team: env.ADMIN_ORG_NAME?.trim() || "My team",
    });
    if (made !== "created") return "exists";
    console.log(`[uptime] Created the first user ${email}`);
    return "created";
}
