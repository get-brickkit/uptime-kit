import { $ } from "bun";
import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Each test starts processes, which a busy machine does slowly.
setDefaultTimeout(30_000);

const script = (name: string) => join(import.meta.dir, "../scripts/ci", name);
async function run(name: string, args: string[], options: { cwd?: string; env: object }) {
    const child = Bun.spawn([process.execPath, script(name), ...args], {
        cwd: options.cwd,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, ...options.env },
        stdout: "pipe",
        stderr: "pipe",
    });
    const [out, err] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
    ]);
    return { code: await child.exited, text: out + err };
}

it("CI runs the Bun that compiles the image", async () => {
    const read = (path: string) => Bun.file(join(import.meta.dir, "..", path)).text();
    const image = /^FROM oven\/bun:([\d.]+)-alpine@sha256:/m.exec(await read("Dockerfile"));
    expect(image?.[1]).toBe((await read(".bun-version")).trim());
});

describe.concurrent("the release gate", () => {
    const SHA = "a".repeat(40);
    const green = {
        event: "push",
        head_branch: "main",
        run_number: 1,
        status: "completed",
        conclusion: "success",
        html_url: "https://github.test/run/1",
    };
    type Run = Omit<typeof green, "conclusion"> & { conclusion: string | null };

    /** Runs the gate against a GitHub that gives one answer per poll of ci.yml; the last one repeats. */
    async function gate(
        ci: (Run[] | number)[],
        env: Record<string, string> = {},
        supply = [green],
    ) {
        let polls = 0;
        const github = Bun.serve({
            port: 0,
            fetch(request) {
                const url = new URL(request.url);
                expect(url.searchParams.get("head_sha")).toBe(SHA);
                if (url.pathname.includes("/supply-chain.yml/"))
                    return Response.json({ workflow_runs: supply });
                const answer = ci[Math.min(polls++, ci.length - 1)]!;
                return typeof answer === "number"
                    ? new Response("", { status: answer })
                    : Response.json({ workflow_runs: answer });
            },
        });
        try {
            const result = await run("release-gate.ts", [], {
                env: {
                    GITHUB_API_URL: github.url.origin,
                    GITHUB_REF: "refs/heads/main",
                    GITHUB_REPOSITORY: "o/r",
                    GITHUB_SHA: SHA,
                    GH_TOKEN: "t",
                    GATE_POLL_SECONDS: "0.01",
                    ...env,
                },
            });
            return { ...result, polls };
        } finally {
            await github.stop(true);
        }
    }

    it("opens when both workflows passed for the commit", async () => {
        const { code, text } = await gate([[green]]);
        expect(text).toContain("ci.yml passed");
        expect(text).toContain("supply-chain.yml passed");
        expect(code).toBe(0);
    });

    it("waits for a run that is not done, and through an error of GitHub", async () => {
        const running = { ...green, status: "in_progress", conclusion: null };
        const { code, polls } = await gate([[], [running], 502, [running], [green]]);
        expect({ code, polls }).toEqual({ code: 0, polls: 5 });
    });

    it("stops on a red run, names it, and does not wait", async () => {
        const { code, text, polls } = await gate([[{ ...green, conclusion: "failure" }]]);
        expect({ code, polls }).toEqual({ code: 1, polls: 1 });
        expect(text).toContain('ci.yml ended as "failure"');
        expect(text).toContain(green.html_url);
    });

    it("stops on a red supply chain run", async () => {
        const { code, text } = await gate([[green]], {}, [{ ...green, conclusion: "cancelled" }]);
        expect(code).toBe(1);
        expect(text).toContain('supply-chain.yml ended as "cancelled"');
    });

    it("goes by the newest run", async () => {
        const red = { ...green, run_number: 2, conclusion: "failure" };
        expect((await gate([[green, red]])).code).toBe(1);
    });

    it("does not count a run of a pull request, even from a branch named main", async () => {
        const { code, text } = await gate([[{ ...green, event: "pull_request" }]]);
        expect(code).toBe(1);
        expect(text).toContain("ci.yml has no run on main");
    });

    it("stops at its limit, and when GitHub keeps failing", async () => {
        const running = { ...green, status: "queued", conclusion: null };
        const late = await gate([[running]], { GATE_LIMIT_SECONDS: "0.05" });
        expect(late.code).toBe(1);
        expect(late.text).toContain("still waiting for");
        const down = await gate([500]);
        expect(down.code).toBe(1);
        expect(down.text).toContain("GitHub answered 500");
    });

    it("refuses any ref but main", async () => {
        const { code, text } = await gate([[green]], { GITHUB_REF: "refs/heads/fix" });
        expect(code).toBe(1);
        expect(text).toContain("A release starts from main");
    });
});

describe.concurrent("the review of new dependencies", () => {
    const folders: string[] = [];
    afterAll(() => folders.forEach((dir) => rmSync(dir, { recursive: true })));
    const DAY = 86_400_000;
    const registry: Record<string, object> = {
        "good-one": { license: "(GPL-3.0 OR MIT)" },
        "too-new": { license: "MIT", age: 1 },
        ours: { license: "MIT", age: 1 },
        copyleft: { license: "AGPL-3.0" },
        "both-sides": { license: "MIT AND GPL-3.0" },
        nameless: {},
        runs: { license: "MIT", scripts: { postinstall: "node x.js" } },
        sneaky: { license: "MIT\n::add-mask::x" },
    };
    const npm = Bun.serve({
        port: 0,
        fetch(request) {
            const { age = 30, ...release } = registry[
                new URL(request.url).pathname.slice(1)
            ] as any;
            return Response.json({
                time: { "1.0.0": new Date(Date.now() - age * DAY).toISOString() },
                versions: { "1.0.0": release },
            });
        },
    });
    afterAll(() => npm.stop(true));

    async function review(added: Record<string, unknown[]>, manifest: object = {}, files = {}) {
        const dir = mkdtempSync(join(tmpdir(), "wakebird-ci-"));
        folders.push(dir);
        const git = (...args: string[]) =>
            $`git -c user.name=t -c user.email=t@example.com -c commit.gpgsign=false ${args}`
                .cwd(dir)
                .quiet();
        const write = async (packages: object, extra: object) => {
            await Bun.write(join(dir, "bun.lock"), JSON.stringify({ packages }));
            await Bun.write(
                join(dir, "package.json"),
                JSON.stringify({ trustedDependencies: [], ...extra }),
            );
        };
        await git("init", "-q");
        await Bun.write(
            join(dir, "bunfig.toml"),
            '[install]\nminimumReleaseAge = 259200\nminimumReleaseAgeExcludes = ["ours"]\n',
        );
        const old = { old: ["old@1.0.0", "", {}, "sha512-a"] };
        await write(old, {});
        await git("add", ".");
        await git("commit", "-qm", "base");
        await write({ ...old, ...added }, manifest);
        for (const [path, text] of Object.entries(files)) {
            mkdirSync(join(dir, path, ".."), { recursive: true });
            await Bun.write(join(dir, path), text as string);
        }
        await git("add", ".");
        await git("commit", "-qm", "change", "--allow-empty");
        return run("review-dependencies.ts", [], {
            cwd: dir,
            env: { NPM_REGISTRY: npm.url.origin },
        });
    }
    const from = (name: string) => ({ [name]: [`${name}@1.0.0`, "", {}, "sha512-b"] });

    it("passes a change that adds nothing, and asks the registry for nothing", async () => {
        const { code, text } = await review({});
        expect(text).toContain("Packages added or updated: 0. Patches changed: 0.");
        expect(code).toBe(0);
    });

    it("names a new package and passes it when nothing is wrong with it", async () => {
        const { code, text } = await review(from("good-one"));
        expect(text).toContain("::warning file=bun.lock::good-one is a new package.");
        expect(code).toBe(0);
    });

    it.each([
        ["too-new", "was published 1.0 days ago"],
        ["copyleft", 'has the licence "AGPL-3.0"'],
        ["both-sides", 'has the licence "MIT AND GPL-3.0"'],
        ["nameless", 'has the licence "none"'],
    ])("fails on %s", async (name, reason) => {
        const { code, text } = await review(from(name));
        expect(text).toContain(`::error file=bun.lock::${name}@1.0.0 ${reason}`);
        expect(code).toBe(1);
    });

    it("lets a package named in bunfig.toml in early", async () => {
        expect((await review(from("ours"))).code).toBe(0);
    });

    it.each([
        ["another registry", ["evil@1.0.0", "https://npm.evil.test/", {}, "sha512-b"]],
        ["a git address", ["evil@github:evil/evil#abc", {}, "evil-evil-abc"]],
    ])("fails on a package from %s", async (_, entry) => {
        const { code, text } = await review({ evil: entry });
        expect(text).toContain("does not come from the npm registry");
        expect(code).toBe(1);
    });

    it("fails when a package keeps its version and gets other content", async () => {
        const { code, text } = await review({ old: ["old@1.0.0", "", {}, "sha512-other"] });
        expect(text).toContain("old@1.0.0 has another checksum than before");
        expect(code).toBe(1);
        const moved = await review({
            old: ["old@1.0.0", "https://npm.evil.test/", {}, "sha512-a"],
        });
        expect(moved.text).toContain("old@1.0.0 does not come from the npm registry");
        expect(moved.code).toBe(1);
    });

    it("warns about an install script, and fails when the change lets it run", async () => {
        const quiet = await review(from("runs"));
        expect(quiet.text).toContain("runs@1.0.0 has an install script. Bun does not run it.");
        expect(quiet.code).toBe(0);
        const trusted = await review(from("runs"), { trustedDependencies: ["runs"] });
        expect(trusted.text).toContain(
            "::error file=package.json::runs may run its install script",
        );
        expect(trusted.code).toBe(1);
        const unset = await review({}, { trustedDependencies: undefined });
        expect(unset.text).toContain("trustedDependencies is missing");
        expect(unset.code).toBe(1);
    });

    it("points at a changed patch, wherever package.json keeps it", async () => {
        const { code, text } = await review(
            {},
            { patchedDependencies: { "old@1.0.0": "elsewhere/old.patch" } },
            { "patches/other.patch": "x", "elsewhere/old.patch": "y" },
        );
        expect(text).toContain("::warning file=patches/other.patch::");
        expect(text).toContain("::warning file=elsewhere/old.patch::");
        expect(code).toBe(0);
    });

    it("does not let the registry write a workflow command", async () => {
        const { code, text } = await review(from("sneaky"));
        expect(code).toBe(1);
        expect(text).not.toMatch(/^::add-mask::/m);
    });
});
