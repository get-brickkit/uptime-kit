import { describe, expect, it } from "bun:test";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { account, member, organization, user } from "../src/auth-schema";
import {
    bootstrapAdmin,
    createOwner,
    issueSetupLink,
    linkDigest,
    linkOpens,
} from "../src/bootstrap";
import { setupLink } from "../src/schema";
import { hasDatabase, TEST_DATABASE_URL } from "./db";
import { expectStatus, open } from "./helpers";

const BASE = "http://localhost:5179";
const ADA = { email: "Ada@Example.com", password: "correct horse battery" };

type Server = Awaited<ReturnType<typeof open>>;

async function fresh(options: Parameters<typeof open>[0] = {}) {
    const x = await open({ edition: "self-hosted", ...options });
    const lines: string[] = [];
    const issue = async () => {
        await issueSetupLink(x.db, BASE, (line) => lines.push(line));
        return lines.at(-1)!.split("#")[1]!;
    };
    return { x, lines, issue };
}

let visitor = 0;
const post = (x: Server, path: string, body: unknown, ip = `10.9.0.${++visitor}`) =>
    x.send(`/api/uptime/${path}`, "POST", body, { "x-forwarded-for": ip });
const setupNeeded = async (x: Server) =>
    ((await (await x.send("/api/uptime/instance", "GET")).json()) as { setupNeeded: boolean })
        .setupNeeded;

const nothingMade = async (x: Server) => {
    for (const table of [user, account, organization, member])
        expect(await x.rows(table)).toHaveLength(0);
};

describe.skipIf(!hasDatabase)("first account setup", () => {
    it("prints a link with the token after the #, and stores only its hash", async () => {
        const { x, lines, issue } = await fresh();
        const token = await issue();
        expect(lines).toEqual([
            `[uptime] No account yet. Create the first one at ${BASE}/setup#${token}`,
        ]);
        expect(Buffer.from(token, "base64url")).toHaveLength(32);
        const stored = (await x.rows(setupLink)) as { tokenHash: string }[];
        expect(stored).toHaveLength(1);
        expect(JSON.stringify(stored)).not.toContain(token);
    });

    it("makes the owner of the first team, who can sign in, and then is gone", async () => {
        const { x, issue } = await fresh();
        const token = await issue();
        expect(await setupNeeded(x)).toBe(true);
        expect(await (await post(x, "check-setup-link", { token })).json()).toEqual({
            valid: true,
        });

        const made = await post(x, "setup", { token, ...ADA, name: "Ada", team: "Acme" });
        await expectStatus(made, 200);
        expect(await made.json()).toEqual({ email: "ada@example.com" });
        const ada = await x.signIn("ada@example.com", ADA.password);
        await expectStatus(await ada.raw("/api/uptime/overview"), 200);
        expect((await x.rows(organization)) as unknown[]).toMatchObject([{ name: "Acme" }]);
        expect((await x.rows(member)) as unknown[]).toMatchObject([{ role: "owner" }]);
        expect((await x.rows(user)) as unknown[]).toMatchObject([{ name: "Ada" }]);

        expect(await setupNeeded(x)).toBe(false);
        expect(await x.rows(setupLink)).toHaveLength(0);
        expect(await (await post(x, "check-setup-link", { token })).json()).toEqual({
            valid: false,
        });
        const again = await post(x, "setup", {
            token,
            email: "eve@example.com",
            password: "p".repeat(8),
        });
        await expectStatus(again, 409);
        expect(await x.rows(user)).toHaveLength(1);
    });

    it("refuses a stranger: no token, a wrong one, an old one, and sign-up", async () => {
        const { x, issue } = await fresh();
        const old = await issue();
        const current = await issue();
        for (const token of ["", "a".repeat(43), old]) {
            expect(await (await post(x, "check-setup-link", { token })).json()).toEqual({
                valid: false,
            });
            await expectStatus(await post(x, "setup", { token, ...ADA }), 403);
        }
        await expectStatus(await post(x, "setup", ADA), 400);
        await expectStatus(
            await x.send("/api/auth/sign-up/email", "POST", { ...ADA, name: "eve" }),
            403,
        );
        await nothingMade(x);
        await expectStatus(await post(x, "setup", { token: current, ...ADA }), 200);
    });

    it("never puts the token or the password in an answer", async () => {
        const { x, issue } = await fresh();
        const token = await issue();
        const password = "hunter2-very-secret";
        const answers = [
            await x.send("/api/uptime/instance", "GET"),
            await post(x, "check-setup-link", { token }),
            await post(x, "check-setup-link", { token, extra: token }),
            await post(x, "setup", { token, email: "nope", password }),
            await post(x, "setup", { token, email: "a@b.co", password: "short" }),
            await post(x, "setup", { token, email: "a@b.co", password: password.repeat(20) }),
            await post(x, "setup", { token, email: 7, password }),
            await post(x, "setup", { token: `${token}x`, email: "a@b.co", password }),
            await post(x, "setup", { token: token.repeat(3), email: "a@b.co", password }),
        ];
        for (const answer of answers) {
            const text = await answer.text();
            expect(text).not.toContain(token);
            expect(text).not.toContain(password);
        }
        await nothingMade(x);
    });

    it("takes only an email that sign-in takes", async () => {
        const { x, issue } = await fresh();
        const token = await issue();
        for (const email of ["a@b", "a..b@example.com", "a b@example.com"])
            await expectStatus(
                await post(x, "setup", { token, email, password: ADA.password }),
                400,
            );
        await nothingMade(x);
    });

    it("says in plain words what is wrong with a field", async () => {
        const { x, issue } = await fresh();
        const token = await issue();
        const good = { token, email: "a@b.co", password: ADA.password };
        const long = "a".repeat(150);
        for (const [fields, message] of [
            [{ name: long }, "Use a name of 100 characters or less"],
            [{ team: long }, "Use a team name of 100 characters or less"],
            [{ email: `${"a".repeat(300)}@b.co` }, "Enter a valid email address"],
            [{ password: "p".repeat(500) }, "Use a password of 8 to 128 characters"],
            [{ name: "A\u0000da" }, "The name has a character that cannot be saved"],
            [{ team: "Ac\u0000me" }, "The team name has a character that cannot be saved"],
            [{ email: "a\u0000@b.co" }, "Enter a valid email address"],
        ] as const) {
            const answer = await post(x, "setup", { ...good, ...fields });
            expect(await answer.json()).toMatchObject({ message });
            expect(answer.status).toBe(400);
        }
        await nothingMade(x);
    });

    it("limits tries from one address", async () => {
        const { x, issue } = await fresh();
        await issue();
        const statuses: number[] = [];
        for (let i = 0; i < 12; i++)
            statuses.push(
                (await post(x, "setup", { token: `wrong${i}`, ...ADA }, "10.8.0.1")).status,
            );
        expect(statuses).toEqual([...Array(10).fill(403), 429, 429]);
        const checks: number[] = [];
        for (let i = 0; i < 21; i++)
            checks.push((await post(x, "check-setup-link", { token: "x" }, "10.8.0.2")).status);
        expect(checks.at(-1)).toBe(429);
    });

    it("lets exactly one of several requests at once win", async () => {
        const { x, issue } = await fresh({ maxConnections: 5 });
        const token = await issue();
        const answers = await Promise.all(
            [1, 2, 3, 4, 5].map((n) =>
                post(x, "setup", { token, email: `p${n}@example.com`, password: ADA.password }),
            ),
        );
        expect(answers.map((a) => a.status).sort()).toEqual([200, 409, 409, 409, 409]);
        for (const table of [user, account, organization, member])
            expect(await x.rows(table)).toHaveLength(1);
    });

    it("leaves nothing behind when it fails half way, and the same link still works", async () => {
        const { x, issue } = await fresh();
        const token = await issue();
        // The crash is in this handle only: a trigger would stay in the database if the test were stopped.
        const crashing = {
            transaction: (run: (tx: any) => Promise<unknown>) =>
                x.db.transaction((tx: any) =>
                    run(
                        new Proxy(tx, {
                            get: (target, key) =>
                                key === "insert"
                                    ? (table: unknown) => {
                                          if (table === member) throw new Error("crash");
                                          return target.insert(table);
                                      }
                                    : Reflect.get(target, key),
                        }),
                    ),
                ),
        };
        const input = { ...ADA, name: "Ada", team: "Acme" };
        await expect(createOwner(x.auth, crashing, input, linkDigest(token))).rejects.toThrow(
            "crash",
        );
        await nothingMade(x);
        expect(await setupNeeded(x)).toBe(true);
        await expectStatus(await post(x, "setup", { token, ...ADA }), 200);
    });

    it("keeps the last printed link working when several processes start at once", async () => {
        const { x } = await fresh();
        const printed: string[] = [];
        const processes = [1, 2, 3, 4, 5].map(() =>
            drizzle({ client: postgres(TEST_DATABASE_URL!, { max: 1 }) }),
        );
        try {
            for (let round = 0; round < 3; round++) {
                await Promise.all(
                    processes.map((db) => issueSetupLink(db, BASE, (line) => printed.push(line))),
                );
                const tokens = printed.map((line) => line.split("#")[1]!);
                expect(await linkOpens(x.db, tokens.at(-1)!)).toBe(true);
                for (const older of tokens.slice(0, -1))
                    expect(await linkOpens(x.db, older)).toBe(false);
            }
        } finally {
            await Promise.all(processes.map((db) => db.$client.end()));
        }
    });

    it("prints no link once there is an account, and forgets the old one", async () => {
        const { x, lines, issue } = await fresh();
        await issue();
        const env = { ADMIN_EMAIL: ADA.email, ADMIN_PASSWORD: ADA.password };
        expect(await bootstrapAdmin(x.auth, x.db, env)).toBe("created");
        expect(await x.rows(setupLink)).toHaveLength(0);
        await issueSetupLink(x.db, BASE, (line) => lines.push(line));
        expect(lines).toHaveLength(1);
        expect(await x.rows(setupLink)).toHaveLength(0);
        await x.signIn("ada@example.com", ADA.password);
    });

    it("is not there in the cloud edition", async () => {
        const { x, issue } = await fresh({ edition: "cloud" });
        const token = await issue();
        expect(await setupNeeded(x)).toBe(false);
        await expectStatus(await post(x, "check-setup-link", { token }), 404);
        await expectStatus(await post(x, "setup", { token, ...ADA }), 404);
        await nothingMade(x);
    });
});
