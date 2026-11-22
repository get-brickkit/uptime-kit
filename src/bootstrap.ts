import { createTeam, type Auth } from "./auth";
import { user } from "./auth-schema";

/**
 * Self-hosted first run: with no user yet, make the admin from `ADMIN_EMAIL` and
 * `ADMIN_PASSWORD`, owner of a team named `ADMIN_ORG_NAME`. Does nothing once any user exists.
 */
export async function bootstrapAdmin(
    auth: Auth,
    db: any,
    env: Record<string, string | undefined> = process.env,
): Promise<"exists" | "created" | "missing"> {
    const [any] = await db.select({ id: user.id }).from(user).limit(1);
    if (any) return "exists";
    const email = env.ADMIN_EMAIL?.trim().toLowerCase() ?? "";
    const password = env.ADMIN_PASSWORD ?? "";
    if (!/^[^\s@]+@[^\s@]+$/.test(email) || password.length < 8) {
        console.warn(
            "[uptime] No user exists yet. Set ADMIN_EMAIL (an address) and ADMIN_PASSWORD (8 or more characters) and restart to create the first user.",
        );
        return "missing";
    }
    const created = await auth.bootstrapping(() =>
        auth.api.signUpEmail({ body: { email, password, name: email.split("@")[0]! } }),
    );
    await createTeam(auth, env.ADMIN_ORG_NAME?.trim() || "My team", created.user.id);
    console.log(`[uptime] Created the first user ${email}`);
    return "created";
}
