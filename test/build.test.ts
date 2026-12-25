import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { Effect, Exit, Redacted, Scope } from "effect";
import { aliased, replaced } from "../scripts/leave-out";
import { user } from "../src/auth-schema";
import { databaseTls, ignoredDatabase, openDatabase } from "../src/pg";
import { DATABASE_TIMEOUT_MS, TEST_DATABASE_URL, hasDatabase, prepareDatabase } from "./db";

describe("what the build leaves out", () => {
    it("is still where the build looks for it", () => {
        const root = join(import.meta.dir, "../node_modules");
        const packages = [
            "drizzle-orm",
            "effect",
            "nodemailer",
            "zod",
            "better-auth",
            "@better-auth",
        ];
        const files = packages.flatMap((name) =>
            [...new Bun.Glob("**/*.{js,mjs}").scanSync(join(root, name))].map(
                (file) => `/${name}/${file}`,
            ),
        );
        expect(replaced.filter((filter) => !files.some((file) => filter.test(file)))).toEqual([]);
        expect(aliased.filter((file) => !existsSync(file))).toEqual([]);
    });
});

describe("how the database connection is encrypted", () => {
    const dir = mkdtempSync(join(tmpdir(), "wakebird-tls-"));
    const ca = join(dir, "ca.pem");
    writeFileSync(ca, "a certificate");
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const of = async (query: string, env = {}) => {
        const { ssl, pgDump, warning } = await databaseTls(
            `postgresql://u:p@127.0.0.1:1/app${query}`,
            env,
        );
        const how =
            ssl === undefined || typeof ssl === "boolean"
                ? ssl
                : ssl.rejectUnauthorized === false
                  ? "unverified"
                  : `${ssl.ca ? "own" : "public"} certificate${ssl.checkServerIdentity ? ", any name" : ""}`;
        return [how, pgDump.PGSSLMODE, Boolean(warning)];
    };
    it.each([
        ["", {}, undefined, undefined, false],
        ["?ssl=false", { PGSSLMODE: "require" }, false, "disable", false],
        ["?sslmode=disable", {}, false, "disable", false],
        // The driver reads these itself, and verifies.
        ["?sslmode=require", {}, undefined, "require", false],
        ["?sslmode=prefer", {}, undefined, "prefer", false],
        ["?ssl=true", {}, true, "verify-full", false],
        ["?ssl=verify-full", {}, true, "verify-full", false],
        ["?sslmode=verify-ca", {}, true, "verify-full", false],
        ["?sslrootcert=system", {}, true, "verify-full", false],
        ["", { PGSSLMODE: "verify-full" }, true, "verify-full", false],
        ["?ssl=require", {}, "unverified", "require", true],
        ["", { PGSSLMODE: "require" }, "unverified", "require", true],
        ["", { PGSSL: "require" }, "unverified", "require", true],
        // Nothing listens there. No answer is not a no.
        ["?ssl=prefer", {}, "unverified", "prefer", true],
        [`?sslrootcert=${ca}`, {}, "own certificate, any name", "verify-ca", false],
        [`?sslmode=require&sslrootcert=${ca}`, {}, "own certificate, any name", "verify-ca", false],
        [`?ssl=verify-full&sslrootcert=${ca}`, {}, "own certificate", "verify-full", false],
        [`?sslcert=${ca}&sslkey=${ca}`, {}, "unverified", "require", true],
        // A certificate for the client says nothing about the server.
        [`?sslmode=require&sslcert=${ca}&sslkey=${ca}`, {}, "public certificate", "require", false],
    ])("%s with %p", async (query, env, how, mode, warns) => {
        expect(await of(query, env)).toEqual([how, mode, warns]);
    });
    it.each([
        ["S", "unverified"],
        ["N", false],
    ])("asks a server when it would only prefer TLS: %s", async (answer, how) => {
        const server = createServer(
            (socket) => void socket.once("data", () => socket.write(answer)),
        );
        await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
        const { port } = server.address() as AddressInfo;
        const { ssl } = await databaseTls(`postgresql://u:p@127.0.0.1:${port}/app`, {
            PGSSLMODE: "prefer",
        });
        server.close();
        expect(typeof ssl === "object" ? "unverified" : ssl).toBe(how);
    });
    it.each(["postgresql://u:p@%2Ftmp/app", "postgresql://u:p@db/app?host=/tmp"])(
        "does not ask for TLS on a Unix socket when it would only prefer it: %s",
        async (address) => {
            expect((await databaseTls(address, { PGSSLMODE: "prefer" })).ssl).toBe(false);
        },
    );
    it("does not repeat a broken address, which holds the password", async () => {
        const error = await databaseTls("postgresql://u:s3cret#x@db:port/app").catch((e) => e);
        expect(error.message).toContain("DATABASE_URL is not a valid address");
        expect(Bun.inspect(error)).not.toContain("s3cret");
        expect(String(error.message)).not.toContain("s3cret");
    });
});

describe("the warning about `?database=`", () => {
    it.each([
        ["/a?database=b", 'the database "a" from the path'],
        ["/a?database=a&sslmode=disable", 'the database "a" from the path'],
        ["/a?database=b&dbname=c", 'the database "c" from "dbname="'],
        ["?database=b", "the database that has the name of the database user"],
    ])("for %s names the database that is used, and no secret", (rest, used) => {
        const warning = ignoredDatabase(`postgresql://ann:s3cret@db.internal${rest}`)!;
        expect(warning).toContain(`is ignored. Wakebird uses ${used}. Take "database=" out`);
        expect(warning).not.toMatch(/ann|s3cret|db\.internal|"b"/);
    });
    it("is not there for an address without it", () => {
        expect(ignoredDatabase("postgresql://u:p@db/a?dbname=c")).toBeUndefined();
    });
});

describe.skipIf(!hasDatabase)("the app's database", () => {
    const scope = Scope.makeUnsafe();
    let db: any;
    beforeAll(async () => {
        await prepareDatabase();
        const url = Redacted.make(TEST_DATABASE_URL!);
        db = await Effect.runPromise(openDatabase(url, 2).pipe(Scope.provide(scope)));
    }, DATABASE_TIMEOUT_MS);
    afterAll(() => Effect.runPromise(Scope.close(scope, Exit.void)));

    it("tells how many rows a write changed, and Postgres's own error code", async () => {
        const at = new Date("2026-03-04T05:06:07.123Z");
        const ann = { id: "ann", name: "Zoë", email: "ann@example.com", emailVerified: true };
        const row = { ...ann, createdAt: at, updatedAt: at };
        const [made] = await db.insert(user).values(row).returning();
        expect(made).toMatchObject(row);
        const again = await db
            .insert(user)
            .values(row)
            .then(
                () => null,
                (e: Error) => e,
            );
        expect(again.cause.code).toBe("23505");
        const change = (id: string) => db.update(user).set({ name: "Ann" }).where(eq(user.id, id));
        expect((await change("ann")).rowCount).toBe(1);
        expect((await change("nobody")).rowCount).toBe(0);
    });

    const person = (id: string) => ({
        id,
        name: id,
        email: `${id}@example.com`,
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
    });
    const has = async (id: string) =>
        (await db.select({ id: user.id }).from(user).where(eq(user.id, id))).length > 0;

    it("keeps all of a transaction or none, and gives its result", async () => {
        const result = await db.transaction(async (tx: any) => {
            await tx.insert(user).values(person("kept"));
            return "done";
        });
        expect(result).toBe("done");
        expect(await has("kept")).toBe(true);
        const failed = db.transaction(async (tx: any) => {
            await tx.insert(user).values(person("lost"));
            throw new Error("changed my mind");
        });
        await expect(failed).rejects.toThrow("changed my mind");
        expect(await has("lost")).toBe(false);
        // The connection is clean again, more often than there are connections.
        for (let i = 0; i < 5; i++) expect(await has("kept")).toBe(true);
    });

    it("rejects a transaction with the first error, also when that error was caught, and saves nothing", async () => {
        const swallowed = db.transaction(async (tx: any) => {
            await tx.insert(user).values(person("swallowed"));
            await tx
                .insert(user)
                .values(person("swallowed"))
                .catch(() => undefined);
            // Postgres refuses this one only because of the first.
            await tx.execute(sql`select 1`).catch(() => undefined);
            return "saved";
        });
        await expect(swallowed).rejects.toMatchObject({ code: "23505" });
        expect(await has("swallowed")).toBe(false);
    });

    it("rejects a transaction when a statement that nobody waited for fails", async () => {
        const forgotten = db.transaction(async (tx: any) => {
            await tx.insert(user).values(person("forgotten"));
            tx.execute(sql`select 1 / 0 from pg_sleep(0.05)`).catch(() => undefined);
            await Bun.sleep(5);
        });
        await expect(forgotten).rejects.toMatchObject({ code: "22012" });
        expect(await has("forgotten")).toBe(false);
    });

    it("refuses a statement on a transaction that has ended, and keeps it out of the next one", async () => {
        const alone = Scope.makeUnsafe();
        // One connection, so the second transaction gets the one of the first.
        const url = Redacted.make(TEST_DATABASE_URL!);
        const one: any = await Effect.runPromise(openDatabase(url, 1).pipe(Scope.provide(alone)));
        for (const [name, end] of [
            ["committed", () => "done"],
            ["rolled back", () => Promise.reject(new Error("changed my mind"))],
        ] as const) {
            let old: any;
            await one
                .transaction(async (tx: any) => {
                    old = tx;
                    await tx.execute(sql`select 1`);
                    return end();
                })
                .catch(() => undefined);
            const late = await one.transaction((tx: any) =>
                tx.execute(sql`select 1`).then(() =>
                    old
                        .insert(user)
                        .values(person(`late, ${name}`))
                        .then(
                            () => "saved",
                            (error: any) => String(error.cause ?? error),
                        ),
                ),
            );
            expect(late).toContain("The transaction has ended");
            expect(await has(`late, ${name}`)).toBe(false);
        }
        await Effect.runPromise(Scope.close(alone, Exit.void));
    });

    it("holds a lock to the end of the transaction, on its one connection", async () => {
        const order: string[] = [];
        const locked = (name: string) =>
            db.transaction(async (tx: any) => {
                await tx.execute(sql`select pg_advisory_xact_lock(hashtext('wakebird:test'))`);
                order.push(`${name} in`);
                await tx.execute(sql`select pg_sleep(0.1)`);
                order.push(`${name} out`);
            });
        await Promise.all([locked("a"), locked("b")]);
        expect(order[1]).toBe(order[0]!.replace("in", "out"));
        expect(order).toHaveLength(4);
    });

    it("takes a new connection when the server ended the one of a transaction", async () => {
        const cut = db.transaction(async (tx: any) => {
            await tx.execute(sql`SET LOCAL idle_in_transaction_session_timeout = 100`);
            await tx.insert(user).values(person("cut"));
            await Bun.sleep(400);
        });
        await expect(cut).rejects.toThrow();
        for (let i = 0; i < 4; i++) expect(await has("cut")).toBe(false);
    });
});
