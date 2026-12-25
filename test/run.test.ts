import { describe, expect, it } from "bun:test";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import { DATABASE_TIMEOUT_MS, describeDatabase, TEST_DATABASE_URL } from "./db";

const run = (names: string[], env?: Record<string, string>) =>
    start(
        names.map((name) => `./test/fixtures/runs/${name}.ts`),
        env,
    );

const start = async (args: string[], env: Record<string, string> = {}) => {
    const child = Bun.spawn([process.execPath, "scripts/test.ts", ...args], {
        cwd: join(import.meta.dir, ".."),
        env: { ...process.env, DATABASE_URL: "", TEST_DATABASE_URL: "", ...env },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 45_000,
    });
    const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
    ]);
    return { code, output: out + err };
};

describe("bun run test", () => {
    it(
        "prints nothing of a test that passes",
        async () => {
            const { code, output } = await run(["passes"]);
            expect(output).not.toContain("ERROR");
            expect(output).toContain("1 pass, 0 fail, 1 skip in 1 files");
            expect(code).toBe(0);
        },
        DATABASE_TIMEOUT_MS,
    );

    it(
        "prints what a failed test said, and not what the others in its file did",
        async () => {
            const { code, output } = await run(["passes", "fails"], { FORCE_COLOR: "1" });
            expect(output).toContain("what the broken test printed");
            expect(output).toContain('Expected: "wanted"');
            expect(output).toContain("(fail) is broken");
            expect(output).not.toContain("ERROR: refused");
            expect(output).toContain("Failed:\n  fails.ts");
            expect(output).toContain("28 pass, 1 fail, 1 skip in 2 files");
            expect(code).toBe(1);
        },
        DATABASE_TIMEOUT_MS,
    );

    it(
        "fails, and shows everything, when a file ends before its tests do, also with exit code 0",
        async () => {
            const { code, output } = await run(["crashes"]);
            expect(output).toContain("the last words");
            expect(code).toBe(1);
        },
        DATABASE_TIMEOUT_MS,
    );

    it(
        "shows an error outside a test, also next to a failed test",
        async () => {
            const { code, output } = await run(["outside"]);
            expect(output).toContain("error: broken outside any test");
            expect(output).toContain("(fail) is broken too");
            expect(code).toBe(1);
        },
        DATABASE_TIMEOUT_MS,
    );

    it(
        "finds tests in folders inside a folder and in .tsx files, each once, and none in node_modules",
        async () => {
            const folder = mkdtempSync(join(tmpdir(), "folder-"));
            mkdirSync(join(folder, "deep/er"), { recursive: true });
            const text = 'import { it } from "bun:test";\nit("runs", () => {});\n';
            mkdirSync(join(folder, "node_modules/theirs"), { recursive: true });
            for (const file of [
                "a.test.ts",
                "deep/b.test.ts",
                "deep/er/c.test.tsx",
                "deep/no.ts",
                "node_modules/theirs/d.test.ts",
            ])
                writeFileSync(join(folder, file), text);
            const { output } = await start([folder, join(folder, "a.test.ts")]);
            for (const file of ["a.test.ts", "b.test.ts", "c.test.tsx"])
                expect(output).toContain(`ok   ${file}`);
            expect(output).toContain("3 pass, 0 fail, 0 skip in 3 files");
        },
        DATABASE_TIMEOUT_MS,
    );

    it(
        "fails when a folder holds no test",
        async () => {
            const { code, output } = await start(["src"]);
            expect(output).toBe("No test files in src.\n");
            expect(code).toBe(1);
        },
        DATABASE_TIMEOUT_MS,
    );

    it(
        "names a file that never ends, stops it with what it started, and goes on",
        async () => {
            const { code, output } = await run(["endless", "passes"], {
                TEST_PARTS: "1",
                // Time for the file to start, also on a busy machine.
                TEST_FILE_LIMIT_SEC: "10",
            });
            expect(output).toMatch(
                /FAIL endless\.ts .*\nIt did not end in 10 s, and was stopped\./,
            );
            const server = Number(/started (\d+) and never done/.exec(output)![1]);
            // Signal 0 only asks whether the process is there.
            expect(() => process.kill(server, 0)).toThrow("ESRCH");
            expect(output).toContain("ok   passes.ts");
            expect(code).toBe(1);
        },
        DATABASE_TIMEOUT_MS,
    );

    it(
        "says where flags go, and starts no file",
        async () => {
            const { code, output } = await start(["test/api.test.ts", "-t", "name"]);
            expect(output).toBe(
                '"bun run test" takes files, not -t. For flags, use "bun test <file> -t".\n',
            );
            expect(code).toBe(1);
        },
        DATABASE_TIMEOUT_MS,
    );

    it(
        "says that a test ran out of time",
        async () => {
            const { output } = await run(["slow"]);
            expect(output).toContain("timed out after 50ms");
            // The whole output of the file is not what says it.
            expect(output).not.toContain("Ran 1 test");
        },
        DATABASE_TIMEOUT_MS,
    );

    it(
        "goes on after a failed test that only quotes the line of a lost database",
        async () => {
            const { output } = await run(["quotes", "passes"], { TEST_PARTS: "1" });
            expect(output).toContain("1 pass, 1 fail, 1 skip in 2 files");
            expect(output).not.toContain("Stopped early");
        },
        DATABASE_TIMEOUT_MS,
    );

    it(
        "says that the database tests were skipped when there is no database",
        async () => {
            const { output } = await run(["passes"]);
            expect(output).toContain("1 tests skipped. The database tests need TEST_DATABASE_URL");
        },
        DATABASE_TIMEOUT_MS,
    );
});

describeDatabase("bun run test with a database", () => {
    const url = new URL(TEST_DATABASE_URL ?? "postgresql://unused/");
    const name = `wakebird_run_${process.pid}`;
    url.pathname = `/${name}`;
    const both = { TEST_DATABASE_URL: url.href, TEST_PARTS: "2" };
    const query = async <T>(ask: (sql: postgres.Sql) => Promise<T>) => {
        const admin = new URL(url);
        admin.pathname = "/postgres";
        const sql = postgres(admin.href, { max: 1 });
        try {
            return await ask(sql);
        } finally {
            await sql.end();
        }
    };
    const left = () =>
        query(async (sql) =>
            (
                await sql`SELECT datname FROM pg_database WHERE starts_with(datname, ${`${name}_part`})`
            ).map((row) => row.datname),
        );

    it(
        "gives files that run side by side a database each, names what was skipped, and leaves none behind",
        async () => {
            const { code, output } = await run(["database-one", "database-two", "passes"], both);
            expect(output).toContain("3 pass, 0 fail, 1 skip in 3 files");
            expect(output).toContain("2 at a time");
            expect(output).toContain("Skipped:\n  cannot run here");
            expect(code).toBe(0);
            expect(await left()).toEqual([]);
        },
        DATABASE_TIMEOUT_MS,
    );

    it(
        "does not start while another run uses its databases",
        async () => {
            await query(async (sql) => {
                await sql`SELECT pg_advisory_lock(hashtext(${`${name}_part1`}))`;
                const { code, output } = await run(["database-one"], both);
                expect(output).toContain("Another run uses this TEST_DATABASE_URL");
                expect(output).not.toContain("pass");
                expect(code).toBe(1);
            });
        },
        DATABASE_TIMEOUT_MS,
    );

    it(
        "ends when the server goes silent in the middle, and says that its databases are still there",
        async () => {
            const sockets = new Set<Socket>();
            let silent = false;
            const proxy = createServer((client) => {
                const server = connect(Number(url.port || 5432), url.hostname);
                for (const socket of [client, server]) {
                    sockets.add(socket);
                    socket.on("error", () => {});
                }
                client.on("data", (data) => {
                    if (silent) return;
                    server.write(data);
                    // Two seconds after the run has claimed its databases, and is on its first file.
                    if (data.includes("pg_try_advisory_lock"))
                        setTimeout(() => (silent = true), 2_000);
                });
                server.on("data", (data) => silent || client.write(data));
                client.on("close", () => server.destroy());
            });
            await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
            const through = new URL(url);
            through.host = `127.0.0.1:${(proxy.address() as AddressInfo).port}`;
            try {
                const { code, output } = await run(["../long-test", "passes"], {
                    TEST_DATABASE_URL: through.href,
                    TEST_PARTS: "1",
                    PGCONNECT_TIMEOUT: "1",
                });
                expect(output).toContain("Cannot reach the test Postgres");
                expect(output).toContain("The test databases are still there: ");
                expect(output).toContain("Stopped early: 1 files did not run.");
                expect(code).toBe(1);
            } finally {
                for (const socket of sockets) socket.destroy();
                proxy.close();
            }
        },
        DATABASE_TIMEOUT_MS,
    );

    it(
        "says once that the server does not answer, and starts no file",
        async () => {
            const gone = "postgresql://uptime:s3cret@127.0.0.1:1/x_test";
            const { code, output } = await run(["passes"], { TEST_DATABASE_URL: gone });
            expect(output.match(/Cannot reach the test Postgres at 127\.0\.0\.1:1/g)).toHaveLength(
                1,
            );
            expect(output).not.toContain("passes.ts");
            expect(output).not.toContain("s3cret");
            expect(code).toBe(1);
        },
        DATABASE_TIMEOUT_MS,
    );

    it(
        "says in one line what the server said when it refuses the user",
        async () => {
            const wrong = new URL(url);
            wrong.username = "wakebird_no_such_user";
            const { code, output } = await run(["passes"], { TEST_DATABASE_URL: wrong.href });
            expect(output).toMatch(
                /^The test Postgres at \S+ refused: .*wakebird_no_such_user.*\n$/,
            );
            expect(code).toBe(1);
        },
        DATABASE_TIMEOUT_MS,
    );
});
