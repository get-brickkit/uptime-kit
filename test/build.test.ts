import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { Effect, Exit, Redacted, Scope } from "effect";
import { aliased, replaced } from "../scripts/leave-out";
import { user } from "../src/auth-schema";
import { openDatabase, withSslMode } from "../src/pg";
import { TEST_DATABASE_URL, hasDatabase, prepareDatabase } from "./db";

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

describe("the database address", () => {
    const at = (query: string, env = {}) =>
        new URL(withSslMode(`postgresql://u:p%40ss@db:5432/app${query}`, env)).searchParams.get(
            "sslmode",
        );
    it("keeps the connection encrypted for every setting that asked for it before", () => {
        expect(at("?ssl=true")).toBe("require");
        expect(at("?ssl=1")).toBe("require");
        expect(at("?ssl=verify-full")).toBe("verify-full");
        expect(at("", { PGSSLMODE: "require" })).toBe("require");
        expect(at("", { PGSSL: "true" })).toBe("require");
    });
    it("leaves alone an address that says it, or that asks for nothing", () => {
        expect(at("?sslmode=prefer&ssl=true", { PGSSLMODE: "require" })).toBe("prefer");
        expect(at("?ssl=false", { PGSSLMODE: "require" })).toBeNull();
        expect(at("")).toBeNull();
        expect(withSslMode("not an address", {})).toBe("not an address");
        expect(withSslMode("postgresql://u:p%40ss@db/app?ssl=true", {})).toStartWith(
            "postgresql://u:p%40ss@db/app?",
        );
    });
});

describe.skipIf(!hasDatabase)("the app's database", () => {
    const scope = Scope.makeUnsafe();
    let db: any;
    beforeAll(async () => {
        await prepareDatabase();
        const url = Redacted.make(TEST_DATABASE_URL!);
        db = await Effect.runPromise(openDatabase(url, 2).pipe(Scope.provide(scope)));
    });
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
});
