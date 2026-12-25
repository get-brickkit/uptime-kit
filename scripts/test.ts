/**
 * Runs the test files side by side, each worker with a database of its own, and prints the output of failed tests only.
 *
 *     bun run test                       every file
 *     bun run test test/api.test.ts      these files, or the ones in these folders
 *     TEST_PARTS=1 bun run test          one file at a time
 */
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import postgres from "postgres";
import { requireDatabase, STOPPED, TEST_DATABASE_URL } from "../test/db";

/** Files that mostly wait. They start first, so that none of them is left to run alone at the end. */
const SLOWEST = [
    "sso.test.ts",
    "locations-broken.test.ts",
    "locations-cut.test.ts",
    "locations-killed.test.ts",
    "locations-late.test.ts",
    "locations-process.test.ts",
    "accounts.test.ts",
    "harness.test.ts",
    "subscribers.test.ts",
    "monitoring.test.ts",
    "install.test.ts",
];
const rank = (file: string) => {
    const at = SLOWEST.indexOf(basename(file));
    return at === -1 ? SLOWEST.length : at;
};

const root = join(import.meta.dir, "..");
const asked = process.argv.slice(2);
const flag = asked.find((arg) => arg.startsWith("-"));
if (flag) {
    console.error(
        `"bun run test" takes files, not ${flag}. For flags, use "bun test <file> ${flag}".`,
    );
    process.exit(1);
}
const testsIn = (path: string) =>
    statSync(path, { throwIfNoEntry: false })?.isDirectory()
        ? [...new Bun.Glob("**/*.test.{ts,tsx}").scanSync({ cwd: path, absolute: true })].filter(
              (file) => !file.includes("/node_modules/"),
          )
        : [path];
const from = asked.length > 0 ? asked.map((path) => resolve(path)) : [join(root, "test")];
const files = [...new Set(from.flatMap(testsIn))].sort(
    (a, b) => rank(a) - rank(b) || a.localeCompare(b),
);
if (files.length === 0) {
    console.error(`No test files in ${asked.join(", ")}.`);
    process.exit(1);
}

// One for each core. On a GitHub runner with 4 cores, eight files took 128 s and 82 % of the CPU, and four took 138 s and
// 48 %. A full CPU is what makes the time limits in the app run out.
const wanted = Number(process.env.TEST_PARTS) || Math.min(8, availableParallelism());
const parts = Math.max(1, Math.min(files.length, Math.floor(wanted)));

/** Longer than any file takes, also on a busy machine, and shorter than the CI job. */
const FILE_LIMIT_MS = (Number(process.env.TEST_FILE_LIMIT_SEC) || 600) * 1000;

/** The database of one worker. Postgres cuts a name at 63 bytes, and a test adds "_migration" to it. */
const databaseOf = (part: number) => {
    const url = new URL(TEST_DATABASE_URL!);
    const name = `${url.pathname.slice(1).slice(0, 40)}_part${part}`;
    url.pathname = `/${name}`;
    return { name, url: url.href };
};

async function claimDatabases() {
    if (!TEST_DATABASE_URL) return async () => {};
    await requireDatabase();
    const url = new URL(TEST_DATABASE_URL);
    url.pathname = "/postgres";
    const sql = postgres(url.href, {
        max: 1,
        idle_timeout: 0,
        max_lifetime: null,
        onnotice: () => {},
    });
    const all = Array.from({ length: parts }, (_, i) => databaseOf(i + 1).name);
    // Held by this connection until the end: a second run with the same address would empty and drop these databases.
    const [lock] = await sql`SELECT pg_try_advisory_lock(hashtext(${all[0]!})) AS mine`.catch(
        (error: Error) => {
            console.error(`The test Postgres at ${url.host} refused: ${error.message}`);
            process.exit(1);
        },
    );
    if (!lock!.mine) {
        console.error("Another run uses this TEST_DATABASE_URL. Give this one another name.");
        process.exit(1);
    }
    return async () => {
        const drops = postgres(url.href, { max: parts, onnotice: () => {} });
        // Side by side: each may wait for a checkpoint of the server, and together they wait for the same one.
        await Promise.all(
            all
                .flatMap((part) => [part, `${part}_migration`])
                .map((name) =>
                    drops.unsafe(
                        `DROP DATABASE IF EXISTS "${name.replaceAll('"', '""')}" WITH (FORCE)`,
                    ),
                ),
        );
        await Promise.all([drops.end(), sql.end()]);
    };
}

const count = (output: string, what: string) =>
    Number(new RegExp(`^ *(\\d+) ${what}$`, "m").exec(output)?.[1] ?? 0);

/** What was printed since the test before, for each failed test. */
const failuresIn = (output: string) => {
    // After more than 20 tests Bun lists the failed ones again, under a heading, before it counts them all.
    const [body] = output.split(/^ *\d+ (?:pass|fail|tests? (?:skipped|todo|failed):)$/m, 1);
    return (
        body!
            // The reason of a timeout stands under its result, behind a "^".
            .split(/(?<=^\((?:pass|fail|skip|todo)\) .*\n(?: +\^ .*\n)?)(?! +\^ )/m)
            .filter((piece) => /^\(fail\) /m.test(piece))
    );
};

const total = { pass: 0, fail: 0, skip: 0 };
const skipped = new Set<string>();
const broken: string[] = [];
const running = new Set<Bun.Subprocess>();
let stopped = false;

/** Stops a test file and every process it started. */
const stop = ({ pid }: Bun.Subprocess, signal: NodeJS.Signals) => {
    try {
        process.kill(-pid, signal);
    } catch (error) {
        // It ended just now. macOS says EPERM while nobody has taken note of the end yet.
        const { code } = error as NodeJS.ErrnoException;
        if (code !== "ESRCH" && code !== "EPERM") throw error;
    }
};

async function run(file: string, part: number, logs: string) {
    const started = performance.now();
    const log = join(logs, `${part}.log`);
    // One file for both streams, so that an error stands next to the test that printed it.
    const out = openSync(log, "w");
    const child = Bun.spawn([process.execPath, "test", file], {
        cwd: root,
        env: {
            ...process.env,
            ...(TEST_DATABASE_URL ? { TEST_DATABASE_URL: databaseOf(part).url } : {}),
            // Bun prints no line for a passing test when it runs under a coding agent.
            CLAUDECODE: "",
            AGENT: "",
            // The output is read below, and colours would hide the results in it.
            FORCE_COLOR: "0",
        },
        stdout: out,
        stderr: out,
        // A process group of its own, to stop the servers that a test started together with it.
        detached: true,
    });
    running.add(child);
    let endless = false;
    const limit = setTimeout(() => {
        endless = true;
        stop(child, "SIGKILL");
    }, FILE_LIMIT_MS);
    const code = await child.exited;
    clearTimeout(limit);
    running.delete(child);
    closeSync(out);
    const output = readFileSync(log, "utf8");
    const seen = {
        pass: count(output, "pass"),
        fail: count(output, "fail"),
        skip: count(output, "skip"),
    };
    for (const key of ["pass", "fail", "skip"] as const) total[key] += seen[key];
    for (const [, name] of output.matchAll(/^\(skip\) (.+)$/gm)) skipped.add(name!);
    const ran = /^Ran \d+ tests? /m.test(output);
    const good = code === 0 && ran;
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    console.log(
        `${good ? "ok  " : "FAIL"} ${basename(file)}  ${seen.pass} pass${seen.fail ? `, ${seen.fail} fail` : ""}  ${seconds} s`,
    );
    if (good) return;
    if (endless) console.log(`It did not end in ${FILE_LIMIT_MS / 1000} s, and was stopped.`);
    broken.push(file);
    const failures = ran ? failuresIn(output) : [];
    // A crash, or an error outside a test, belongs to no test: then all of it is shown.
    const enough = failures.length === seen.fail && seen.fail > 0 && count(output, "errors?") === 0;
    console.log(enough ? failures.join("\n") : output);
    // A failed test of the harness prints this line too, and its file runs to the end.
    if (!ran && output.includes(STOPPED)) stopped = true;
}

const started = performance.now();
const dropDatabases = await claimDatabases();
const logs = mkdtempSync(join(tmpdir(), "wakebird-run-"));
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(signal, () => {
        stopped = true;
        for (const child of running) stop(child, "SIGTERM");
    });
const queue = [...files];
try {
    await Promise.all(
        Array.from({ length: parts }, async (_, i) => {
            for (let file; !stopped && (file = queue.shift());) await run(file, i + 1, logs);
        }),
    );
} finally {
    rmSync(logs, { recursive: true, force: true });
    // Dropping waits for a checkpoint, which takes a minute on a busy server. One that went silent never answers.
    const late = Bun.sleep(120_000).then(() => {
        throw new Error("no answer in 2 minutes");
    });
    await Promise.race([dropDatabases(), late]).catch((error: Error) =>
        console.error(`The test databases are still there: ${error.message}`),
    );
}

if (!TEST_DATABASE_URL)
    console.log(
        `\n${total.skip} tests skipped. The database tests need TEST_DATABASE_URL, which is not set.`,
    );
else if (skipped.size > 0)
    console.log(`\nSkipped:\n${[...skipped].map((name) => `  ${name}`).join("\n")}`);
if (broken.length > 0)
    console.log(`\nFailed:\n${broken.map((file) => `  ${basename(file)}`).join("\n")}`);
if (stopped) console.log(`\nStopped early: ${queue.length} files did not run.`);
console.log(
    `\n${total.pass} pass, ${total.fail} fail, ${total.skip} skip in ${files.length - queue.length} files, ${((performance.now() - started) / 1000).toFixed(0)} s, ${parts} at a time`,
);
process.exit(broken.length > 0 || stopped ? 1 : 0);
