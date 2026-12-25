import { $ } from "bun";
import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Each test starts processes, which a busy machine does slowly.
setDefaultTimeout(60_000);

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

it("no job of a release runs before the gate has passed", async () => {
    const file = Bun.file(join(import.meta.dir, "../.github/workflows/release.yml"));
    const { jobs } = Bun.YAML.parse(await file.text()) as {
        jobs: Record<string, { needs?: string | string[]; if?: unknown }>;
    };
    const waits = (name: string): boolean =>
        name === "gate" || [jobs[name]!.needs ?? []].flat().some(waits);
    expect(Object.keys(jobs)).toContain("gate");
    for (const [name, job] of Object.entries(jobs)) {
        expect({ name, waits: waits(name) }).toEqual({ name, waits: true });
        // With one of these, a job also runs after a job it needs has failed.
        expect(String(job.if ?? "")).not.toMatch(/\b(always|failure|cancelled)\s*\(/);
    }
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
        "@a/b": { license: "MIT" },
        runs: { license: "MIT", scripts: { postinstall: "node x.js" } },
        sneaky: { license: "MIT\n::add-mask::x" },
        "tool-gnu": { license: "MIT", libc: ["glibc"] },
        "tool-both": { license: "MIT", libc: ["glibc", "musl"] },
        "tool-none": { license: "MIT", libc: [] },
    };
    const npm = Bun.serve({
        port: 0,
        fetch(request) {
            const name = decodeURIComponent(new URL(request.url).pathname.slice(1));
            const { age = 30, ...release } = registry[name] as any;
            return Response.json({
                time: { "1.0.0": new Date(Date.now() - age * DAY).toISOString() },
                versions: { "1.0.0": release },
            });
        },
    });
    afterAll(() => npm.stop(true));

    const newDir = () => {
        const dir = mkdtempSync(join(tmpdir(), "wakebird-ci-"));
        folders.push(dir);
        return dir;
    };
    const old = {
        old: ["old@1.0.0", "", {}, "sha512-a"],
        "old-gnu": ["old-gnu@1.0.0", "", { os: "linux", libc: "glibc" }, "sha512-c"],
    };
    const BUNFIG = '[install]\nminimumReleaseAge = 259200\nminimumReleaseAgeExcludes = ["ours"]\n';
    const write = async (dir: string, files: Record<string, string>) => {
        for (const [path, text] of Object.entries(files)) {
            mkdirSync(join(dir, path, ".."), { recursive: true });
            await Bun.write(join(dir, path), text);
        }
    };
    const project = (packages: object, manifest: object) => ({
        "bun.lock": JSON.stringify({ trustedDependencies: [], packages }),
        "package.json": JSON.stringify({ trustedDependencies: [], ...manifest }),
    });
    const commit = (dir: string) =>
        $`git add . && git -c user.name=t -c user.email=t@example.com -c commit.gpgsign=false commit -qm x --allow-empty`
            .cwd(dir)
            .quiet();
    // One repository for all tests, copied for each: a commit is the slow part.
    const base = (async () => {
        const dir = newDir();
        // A commit starts git's maintenance in the background, whose files come and go while the folder is copied.
        await $`git init -q && git config maintenance.auto false`.cwd(dir).quiet();
        await write(dir, { "bunfig.toml": BUNFIG, ...project(old, {}) });
        await commit(dir);
        return dir;
    })();

    async function review(added: Record<string, unknown[]>, manifest: object = {}, files = {}) {
        const dir = newDir();
        cpSync(await base, dir, { recursive: true });
        await write(dir, { ...project({ ...old, ...added }, manifest), ...files });
        await commit(dir);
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
        expect(text).toContain("::warning file=bun.lock::New packages: good-one.");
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

    it("fails when bun.lock loses fields, of a package it had or of a new one", async () => {
        const { code, text } = await review({
            "old-gnu": ["old-gnu@1.0.0", "", { os: "linux" }, "sha512-c"],
            ...from("tool-gnu"),
        });
        expect(text).toContain("fields of old-gnu@1.0.0, fields of tool-gnu@1.0.0.");
        expect(text).toContain("git checkout origin/main -- bun.lock && bun install");
        expect(code).toBe(1);
        const whole = ["tool-gnu@1.0.0", "", { libc: "glibc" }, "sha512-b"];
        const open = { ...from("tool-both"), ...from("tool-none") };
        expect((await review({ "tool-gnu": whole, ...open })).code).toBe(0);
    });

    it("fails when bun.lock loses trustedDependencies", async () => {
        const lock = JSON.stringify({ packages: old });
        const { code, text } = await review({}, {}, { "bun.lock": lock });
        expect(text).toContain("::error file=bun.lock::bun.lock lost a part");
        expect(code).toBe(1);
    });

    it.each([
        ["another version", { old: "0.9.0" }, 1],
        ["another version, nested", { old: { ".": "0.9.0" } }, 1],
        ["the same version", { old: "1.0.0" }, 0],
        ["any version", { old: "*" }, 0],
        ["the version of the dependency", { old: "$old" }, 0],
        ["a package that is no dependency", { "old-gnu": "0.9.0" }, 0],
    ])("checks an override with %s", async (_, overrides, expected) => {
        const { code, text } = await review({}, { devDependencies: { old: "1.0.0" }, overrides });
        expect(text.includes("overrides holds old at 0.9.0")).toBe(expected === 1);
        expect(code).toBe(expected);
    });

    it("fails on an override that points at no dependency", async () => {
        const { code, text } = await review({}, { overrides: { old: "$typo" } });
        expect(text).toContain("overrides sets old to $typo, which is no dependency.");
        expect(code).toBe(1);
    });

    it("warns about an install script that stays blocked", async () => {
        const { code, text } = await review(from("runs"));
        expect(text).toContain("runs@1.0.0 has an install script. Bun does not run it.");
        expect(code).toBe(0);
    });

    it("fails when the change lets an install script run", async () => {
        const { code, text } = await review(from("runs"), { trustedDependencies: ["runs"] });
        expect(text).toContain("::error file=package.json::runs may run its install script");
        expect(text).toContain("::warning file=package.json::May now run an install script: runs.");
        expect(code).toBe(1);
    });

    it("fails without trustedDependencies, which turns Bun's own list on", async () => {
        const { code, text } = await review({}, { trustedDependencies: undefined });
        expect(text).toContain("trustedDependencies is missing");
        expect(code).toBe(1);
    });

    it("warns when the change makes the rules for packages weaker", async () => {
        const { code, text } = await review(
            {},
            {},
            {
                "bunfig.toml":
                    '[install]\nminimumReleaseAge = 86400\nminimumReleaseAgeExcludes = ["ours", "theirs"]\nregistry = "https://npm.evil.test/"\n',
                ".npmrc": "registry=https://npm.evil.test/",
                "web/.npmrc": "registry=https://npm.evil.test/",
            },
        );
        for (const warning of [
            "bunfig.toml::Versions wait 1 days now. It was 3.",
            "bunfig.toml::New versions no longer wait for: theirs.",
            "bunfig.toml::This changes the registry",
            ".npmrc::This file can change the registry",
            "web/.npmrc::This file can change the registry",
        ])
            expect(text).toContain(`::warning file=${warning}`);
        expect(code).toBe(0);
    });

    it("says nothing when the rules get stricter", async () => {
        const { code, text } = await review(
            {},
            {},
            { "bunfig.toml": "[install]\nminimumReleaseAge = 604800\n" },
        );
        expect(text).not.toContain("::warning");
        expect(code).toBe(0);
    });

    it("points at a changed patch, wherever package.json keeps it", async () => {
        const { code, text } = await review(
            {},
            { patchedDependencies: { "old@1.0.0": "elsewhere/old.patch" } },
            { "elsewhere/old.patch": "y" },
        );
        expect(text).toContain("::warning file=elsewhere/old.patch::");
        expect(code).toBe(0);
    });

    it("fails when a package moves on and its patch does not", async () => {
        const path = "patches/@a%2Fb@0.9.0.patch";
        const { code, text } = await review(
            from("@a/b"),
            { patchedDependencies: { "@a/b@0.9.0": path } },
            { [path]: "x" },
        );
        expect(text).toContain(
            "::error file=package.json::The patch for @a/b@0.9.0 is not used: bun.lock has @a/b@1.0.0.",
        );
        expect(text).toContain("::error file=patches/@a%252Fb@0.9.0.patch::");
        expect(code).toBe(1);
    });

    it("fails on a patch without a version, and takes any file name", async () => {
        const files = { "patches/fix.patch": "x" };
        const named = { patchedDependencies: { "old@1.0.0": "patches/fix.patch" } };
        expect((await review({}, named, files)).code).toBe(0);
        const bare = { patchedDependencies: { old: "patches/fix.patch" } };
        const { code, text } = await review({}, bare, files);
        expect(text).toContain("The patch for old is not used: bun.lock has old@1.0.0.");
        expect(code).toBe(1);
    });

    it("fails on a patch file that package.json does not name", async () => {
        const { code, text } = await review({}, {}, { "patches/old@1.0.0.patch": "x" });
        expect(text).toContain("patchedDependencies does not name it");
        expect(code).toBe(1);
    });

    it("does not let a file name write a workflow command, or stop the review", async () => {
        const { code, text } = await review({}, {}, { "patches/100%\n::add-mask::x.patch": "x" });
        expect(text).toContain("Patches changed: 1.");
        expect(text).not.toMatch(/^::add-mask::/m);
        expect(code).toBe(1);
    });

    it("does not let the registry write a workflow command", async () => {
        const { code, text } = await review(from("sneaky"));
        expect(code).toBe(1);
        expect(text).not.toMatch(/^::add-mask::/m);
    });
});
