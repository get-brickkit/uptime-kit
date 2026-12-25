import { describe, expect, it, spyOn } from "bun:test";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DATABASE_TIMEOUT_MS, describeDatabase, hasDatabase, TEST_DATABASE_URL } from "./db";
import { open } from "./helpers";
import { run as start, until, untilItAnswers } from "./locations-system";

const postgresError = (code: string, message: string) => {
    const fields = `SFATAL\0VFATAL\0C${code}\0M${message}\0\0`;
    const length = Buffer.alloc(4);
    length.writeInt32BE(Buffer.byteLength(fields) + 4);
    return Buffer.concat([Buffer.from("E"), length, Buffer.from(fields)]);
};

describeDatabase("the test harness", () => {
    it("starts the app before it serves requests, so Brick does not warn", async () => {
        const warn = spyOn(console, "warn");
        try {
            const x = await open();
            await x.send("/api/uptime/overview", "GET");
            expect(warn.mock.calls.join("\n")).not.toContain("nothing started the app");
        } finally {
            warn.mockRestore();
        }
    });

    it("closes the app of a test that is run again and again", async () => {
        const child = Bun.spawn(
            [process.execPath, "test", "--rerun-each", "8", "./test/fixtures/repeated.ts"],
            { cwd: join(import.meta.dir, ".."), stdout: "ignore", stderr: "pipe", timeout: 45_000 },
        );
        const [output, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
        expect(output).toContain(" 8 pass");
        expect(code).toBe(0);
    });

    it("counts a per-address limit, with and without a forwarded address", async () => {
        const x = await open();
        const unlock = async (headers: HeadersInit = {}) =>
            (
                await x.send(
                    "/api/uptime/unlock-page",
                    "POST",
                    { slug: "no-such-page", password: "wrong" },
                    headers,
                )
            ).status;
        const addresses: HeadersInit[] = [{ "x-forwarded-for": "203.0.113.50" }, {}];
        for (const headers of addresses) {
            const seen: number[] = [];
            for (let i = 0; i < 11; i++) seen.push(await unlock(headers));
            expect(seen).toEqual([...Array(10).fill(404), 429]);
        }
    });
});

describe("a server that does not start", () => {
    const says = (script: string) => start([], [process.execPath, "-e", script], {});

    it("is noticed when it ends, with what it printed", async () => {
        const server = says(`console.error("no such setting"); process.exit(3)`);
        const wait = untilItAnswers(server, "http://127.0.0.1:1", 60_000);
        await expect(wait).rejects.toThrow(/ended \(3\) before it answered:\nno such setting/);
    });

    it("is given up on when it never answers, with what it printed", async () => {
        const server = says(`console.log("still loading"); setInterval(() => {}, 1000)`);
        try {
            await until("its first line", 4_000, async () => server.log() !== "");
            const silent = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
            // Refused at once, and taken without a word.
            for (const port of [1, silent.port]) {
                const wait = untilItAnswers(server, `http://127.0.0.1:${port}`, 100);
                await expect(wait).rejects.toThrow(/did not answer in 100 ms:\nstill loading/);
            }
            silent.stop(true);
        } finally {
            server.process.kill("SIGKILL");
        }
    });
});

describe("a test database that does not answer", () => {
    const run = async (port: number) => {
        const child = Bun.spawn([process.execPath, "test", "test/dither.test.ts"], {
            cwd: join(import.meta.dir, ".."),
            env: {
                ...process.env,
                TEST_DATABASE_URL: `postgresql://uptime:s3cret@127.0.0.1:${port}/x_test`,
                PGCONNECT_TIMEOUT: "1",
            },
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

    const stopsWithOneLine = async (port: number) => {
        const { code, output } = await run(port);
        expect(code).toBe(1);
        expect(output).toContain(`Cannot reach the test Postgres at 127.0.0.1:${port}`);
        expect(output).not.toContain("s3cret");
        expect(output).not.toMatch(/\((pass|fail)\)|\d+ (pass|fail)/);
    };

    it(
        "stops the run with one line when the connection is refused",
        async () => {
            await stopsWithOneLine(1);
        },
        DATABASE_TIMEOUT_MS,
    );

    it(
        "stops the run with one line when the server says nothing",
        async () => {
            const silent = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
            try {
                await stopsWithOneLine(silent.port);
            } finally {
                silent.stop(true);
            }
        },
        DATABASE_TIMEOUT_MS,
    );
});

describe.skipIf(!hasDatabase)("time limits", () => {
    it(
        "gives a database test longer, and leaves the others at 5 seconds",
        async () => {
            const child = Bun.spawn(
                [process.execPath, "test", "--timeout", "100", "./test/fixtures/time-limits.ts"],
                {
                    cwd: join(import.meta.dir, ".."),
                    // Bun prints no line for a passing test when it runs under a coding agent.
                    env: { ...process.env, CLAUDECODE: "", AGENT: "" },
                    stdout: "pipe",
                    stderr: "pipe",
                },
            );
            const output = (
                await Promise.all([
                    new Response(child.stdout).text(),
                    new Response(child.stderr).text(),
                    child.exited,
                ])
            )
                .slice(0, 2)
                .join("");
            expect(output).toContain("(pass) database > may be slow");
            expect(output).toContain("(fail) pure > is slow");
            expect(output).toContain("timed out after 5000ms");
        },
        DATABASE_TIMEOUT_MS,
    );
});

describe.skipIf(!hasDatabase)("a test database that changes in the middle of a run", () => {
    // Lets the first connection through to the real server, the one held for the whole run. `later` takes the rest.
    const run = async (
        later: (client: Socket, forward: (client: Socket) => void) => void,
        timeoutSec: number,
        first_?: (client: Socket) => void,
        fixture = "long-test",
    ) => {
        const real = new URL(TEST_DATABASE_URL!);
        let first = true;
        const forward = (client: Socket) => {
            const server = connect(Number(real.port || 5432), real.hostname);
            server.on("error", () => client.destroy());
            client.pipe(server).pipe(client);
        };
        const proxy = createServer((client) => {
            client.on("error", () => {});
            if (!first) return later(client, forward);
            first = false;
            forward(client);
            first_?.(client);
        });
        await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
        const url = new URL(real);
        url.host = `127.0.0.1:${(proxy.address() as { port: number }).port}`;
        try {
            const child = Bun.spawn([process.execPath, "test", `./test/fixtures/${fixture}.ts`], {
                cwd: join(import.meta.dir, ".."),
                env: {
                    ...process.env,
                    TEST_DATABASE_URL: url.toString(),
                    PGCONNECT_TIMEOUT: String(timeoutSec),
                },
                stdout: "ignore",
                stderr: "pipe",
                timeout: 45_000,
            });
            const [output, code] = await Promise.all([
                new Response(child.stderr).text(),
                child.exited,
            ]);
            return { output, code, host: url.host };
        } finally {
            proxy.close();
        }
    };

    it(
        "stops the run with one line while a test is still waiting, when the server goes silent",
        async () => {
            const { output, code, host } = await run(() => {}, 1);
            expect(output).toContain(`Cannot reach the test Postgres at ${host}`);
            expect(code).toBe(1);
        },
        DATABASE_TIMEOUT_MS,
    );

    it(
        "keeps running when it was itself too busy to hear the server in time",
        async () => {
            const { output, code } = await run(
                (client, forward) => forward(client),
                1,
                undefined,
                "blocks",
            );
            expect(output).not.toContain("Cannot reach");
            expect(code).toBe(0);
        },
        DATABASE_TIMEOUT_MS,
    );

    it(
        "keeps running when the server answers with an error",
        async () => {
            const error = postgresError("53300", "sorry, too many clients already");
            let refused = 0;
            const { output, code } = await run(
                (client) => {
                    client.once("data", () => {
                        refused++;
                        client.end(error);
                    });
                },
                2,
                undefined,
                "asks-database",
            );
            expect(refused).toBeGreaterThan(0);
            expect(output).not.toContain("Cannot reach");
            expect(code).toBe(0);
        },
        DATABASE_TIMEOUT_MS,
    );

    it(
        "stops the run with one line when the server restarts, though it is back at once",
        async () => {
            const { output, code } = await run(
                (client, forward) => forward(client),
                5,
                (held) => setTimeout(() => held.destroy(), 3000),
            );
            expect(output).toContain("closed the connection: it stopped or restarted");
            expect(code).toBe(1);
        },
        DATABASE_TIMEOUT_MS,
    );
});

describe("what a run says and leaves behind", () => {
    const child = async (env: Record<string, string> = {}) => {
        const run = Bun.spawn([process.execPath, "test", "test/dither.test.ts"], {
            cwd: join(import.meta.dir, ".."),
            env: { ...process.env, ...env },
            stdout: "ignore",
            stderr: "pipe",
            timeout: 45_000,
        });
        const [output, code] = await Promise.all([new Response(run.stderr).text(), run.exited]);
        return { output, code };
    };

    it(
        "says what the server said when it refuses the password",
        async () => {
            const error = postgresError(
                "28P01",
                'password authentication failed for user "uptime"',
            );
            const server = createServer((client) => {
                client.on("error", () => {});
                client.once("data", () => client.end(error));
            });
            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
            const { port } = server.address() as { port: number };
            try {
                const { output, code } = await child({
                    TEST_DATABASE_URL: `postgresql://uptime:s3cret@127.0.0.1:${port}/x_test`,
                    PGCONNECT_TIMEOUT: "1",
                });
                expect(output).toContain(
                    'password authentication failed for user "uptime" (28P01)',
                );
                expect(output).not.toContain("Cannot reach");
                expect(output).not.toContain("s3cret");
                expect(code).toBe(1);
            } finally {
                server.close();
            }
        },
        DATABASE_TIMEOUT_MS,
    );

    it(
        "removes the temporary folder of a run that was killed, and not of one still going",
        async () => {
            const killed = join(tmpdir(), "wakebird-test-999999999-killed");
            const going = join(tmpdir(), `wakebird-test-${process.pid}-going`);
            // As another user's folder in a shared /tmp: it cannot be removed, and the run goes on.
            const locked = join(tmpdir(), "wakebird-test-999999999-locked");
            mkdirSync(killed);
            mkdirSync(going);
            mkdirSync(join(locked, "inside"), { recursive: true });
            chmodSync(locked, 0o500);
            try {
                expect((await child()).code).toBe(0);
                expect([existsSync(killed), existsSync(going)]).toEqual([false, true]);
            } finally {
                // Root removes it all the same, and then there is nothing to unlock.
                if (existsSync(locked)) chmodSync(locked, 0o700);
            }
        },
        DATABASE_TIMEOUT_MS,
    );
});
