/**
 * Reviews what a change adds to bun.lock, against the base given as the first argument (default: the first parent).
 * Errors stop the pull request. Warnings are for the person who reviews it.
 */
import { $ } from "bun";

const LICENCES = new Set([
    "0BSD",
    "Apache-2.0",
    "BlueOak-1.0.0",
    "BSD-2-Clause",
    "BSD-3-Clause",
    "CC0-1.0",
    "ISC",
    "MIT",
    "MIT-0",
    // Copyleft per file: using the package unchanged asks nothing of Wakebird. Lightning CSS has it.
    "MPL-2.0",
    "Unlicense",
    "Zlib",
]);
/** Packages allowed in spite of a rule, by name, each with the reason. */
const EXCEPTIONS: { licence: Record<string, string>; installScript: Record<string, string> } = {
    licence: {},
    installScript: {},
};

type Lock = {
    trustedDependencies?: string[];
    packages?: Record<string, [id: string, registry?: unknown, ...rest: unknown[]]>;
};
type Manifest = {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    overrides?: Record<string, string | { "."?: string }>;
    trustedDependencies?: string[];
    patchedDependencies?: Record<string, string>;
};
type Bunfig = {
    install?: {
        minimumReleaseAge?: number;
        minimumReleaseAgeExcludes?: string[];
        registry?: unknown;
        scopes?: unknown;
    };
};
type Published = {
    time: Record<string, string>;
    versions: Record<
        string,
        | {
              license?: unknown;
              licenses?: unknown;
              libc?: unknown;
              scripts?: Record<string, string>;
          }
        | undefined
    >;
};

const base = process.argv[2] ?? "HEAD^1";
const registry = process.env.NPM_REGISTRY ?? "https://registry.npmjs.org";
const read = <A>(path: string) =>
    Bun.file(path)
        .text()
        .then((t) => Bun.JSONC.parse(t) as A);
const splitId = (id: string) => {
    const at = id.indexOf("@", 1);
    return { name: id.slice(0, at), version: id.slice(at + 1) };
};
const idsOf = (lock: Lock) => new Set(Object.values(lock.packages ?? {}).map(([id]) => id));

let failed = false;
// Text from the registry, or a file name, could hold a line that GitHub reads as a command.
const clean = (text: string) => text.replace(/[^\x20-\x7e]/g, " ").replaceAll("%", "%25");
const report = (level: "error" | "warning", file: string, text: string) => {
    if (level === "error") failed = true;
    const name = clean(file).replaceAll(":", "%3A").replaceAll(",", "%2C");
    console.log(`::${level} file=${name}::${clean(text)}`);
};

/** An SPDX expression fits when one side of an OR does, or every side of an AND. A mix of both needs a person. */
function licenceFits(expression: string) {
    const plain = expression.replace(/[()]/g, "").trim();
    const either = plain.split(/\s+OR\s+/);
    const all = plain.split(/\s+AND\s+/);
    if (either.length > 1 && all.length > 1) return false;
    return either.length > 1
        ? either.some((one) => LICENCES.has(one))
        : all.every((one) => LICENCES.has(one));
}
const licenceOf = ({ license, licenses }: { license?: unknown; licenses?: unknown }) => {
    const names = [license ?? licenses ?? []]
        .flat()
        .map((l) => (typeof l === "string" ? l : String((l as { type?: unknown })?.type)));
    return names.join(" OR ") || "none";
};

async function changed(...paths: string[]) {
    const names = await $`git diff --name-only --no-renames -z ${base} HEAD -- ${paths}`
        .quiet()
        .text();
    return names.split("\0").filter(Boolean);
}
function versionsOf(id: string) {
    const name = id.replace(/(.)@.*/, "$1");
    const versions = [...idsOf(after)].map(splitId).filter((one) => one.name === name);
    return versions.length
        ? `bun.lock has ${versions.map((one) => `${name}@${one.version}`).join(" and ")}`
        : `bun.lock has no ${name}`;
}

async function published(name: string): Promise<Published> {
    for (let attempt = 1; ; attempt++) {
        const response = await fetch(`${registry}/${encodeURIComponent(name)}`, {
            signal: AbortSignal.timeout(30_000),
        }).catch((error: Error) => error);
        if (response instanceof Response && response.ok) return response.json() as any;
        if (attempt === 3)
            throw new Error(
                `The registry did not answer for ${name}: ${response instanceof Response ? response.status : response.message}`,
            );
        await Bun.sleep(attempt * 1000);
    }
}

const atBase = (path: string) => $`git show ${`${base}:${path}`}`.quiet().text();
const before = Bun.JSONC.parse(await atBase("bun.lock")) as Lock;
const after = await read<Lock>("bun.lock");
const manifest = await read<Manifest>("package.json");
const { install = {} } = Bun.TOML.parse(await Bun.file("bunfig.toml").text()) as Bunfig;
const manifestBefore = JSON.parse(await atBase("package.json")) as Manifest;
const { install: installBefore = {} } = Bun.TOML.parse(await atBase("bunfig.toml")) as Bunfig;
const minAge = install.minimumReleaseAge;
if (!minAge) throw new Error("bunfig.toml sets no minimumReleaseAge");

const known = idsOf(before);
const knownNames = new Set([...known].map((id) => splitId(id).name));
const added = [...idsOf(after)].filter((id) => !known.has(id)).sort();
const rows: string[] = [];
const newNames = new Set<string>();

const hashes = new Map(
    Object.values(before.packages ?? {}).map((entry) => [entry[0], entry.at(-1)]),
);
/** By these Bun picks the build of a tool. A package has the same ones wherever bun.lock lists it. */
const PLATFORM = ["os", "cpu", "libc"];
const fieldsOf = (lock: Lock) =>
    new Map(Object.values(lock.packages ?? {}).map(([id, , fields]) => [id, Object(fields)]));
const fieldsBefore = fieldsOf(before);
const fieldsAfter = fieldsOf(after);
const incomplete = new Set<string>();
for (const [id, fields] of fieldsAfter)
    if (PLATFORM.some((field) => fieldsBefore.get(id)?.[field] && !fields[field]))
        incomplete.add(id);
const foreign = new Set<string>();
for (const [id, source, ...rest] of Object.values(after.packages ?? {})) {
    if (source !== "" || !/^\d+\.\d+\.\d+[\w.+-]*$/.test(splitId(id).version)) {
        foreign.add(id);
        report("error", "bun.lock", `${id} does not come from the npm registry.`);
    } else if (known.has(id) && hashes.get(id) !== rest.at(-1))
        report(
            "error",
            "bun.lock",
            `${id} has another checksum than before, with the same version.`,
        );
}

await Promise.all(
    added.map(async (id) => {
        if (foreign.has(id)) return;
        const { name, version } = splitId(id);
        const { time, versions } = await published(name);
        const release = versions[version];
        const at = Date.parse(time[version] ?? "");
        if (!release || Number.isNaN(at))
            return report("error", "bun.lock", `${id} is not on the npm registry.`);

        // For a build that runs on both, or names none, Bun writes nothing.
        const oneLibc = [release.libc ?? []].flat().length === 1;
        if (oneLibc && !fieldsAfter.get(id).libc) incomplete.add(id);
        const notes: string[] = [];
        const ageSeconds = (Date.now() - at) / 1000;
        const days = (ageSeconds / 86_400).toFixed(1);
        if (ageSeconds < minAge && !install.minimumReleaseAgeExcludes?.includes(name)) {
            notes.push("too recent");
            report(
                "error",
                "bun.lock",
                `${id} was published ${days} days ago. Versions wait ${minAge / 86_400} days: use an older one, or add the package to minimumReleaseAgeExcludes in bunfig.toml with a reason.`,
            );
        }
        const licence = licenceOf(release);
        if (!licenceFits(licence) && !Object.hasOwn(EXCEPTIONS.licence, name)) {
            notes.push("licence");
            report(
                "error",
                "bun.lock",
                `${id} has the licence "${licence}", which is not on the list that fits MIT in scripts/ci/review-dependencies.ts.`,
            );
        }
        if (["preinstall", "install", "postinstall"].some((s) => release.scripts?.[s])) {
            notes.push("install script");
            report("warning", "bun.lock", `${id} has an install script. Bun does not run it.`);
        }
        if (!knownNames.has(name)) {
            notes.push("new package");
            newNames.add(name);
        }
        rows.push(`| ${id} | ${clean(licence)} | ${days} | ${notes.join(", ")} |`);
    }),
);

const lost = [
    ...[...incomplete].sort().map((id) => `fields of ${id}`),
    ...(manifest.trustedDependencies && !after.trustedDependencies ? ["trustedDependencies"] : []),
];
if (lost.length)
    report(
        "error",
        "bun.lock",
        `bun.lock lost a part, as when Dependabot writes it: ${lost.join(", ")}. A plain install does not bring it all back. Run: git checkout origin/main -- bun.lock && bun install`,
    );

// One warning for all: GitHub shows ten for each step.
if (newNames.size)
    report("warning", "bun.lock", `New packages: ${[...newNames].sort().join(", ")}.`);
if (!manifest.trustedDependencies)
    report(
        "error",
        "package.json",
        "trustedDependencies is missing. Without it Bun runs the install scripts of its own list of packages.",
    );
for (const name of manifest.trustedDependencies ?? [])
    if (!Object.hasOwn(EXCEPTIONS.installScript, name))
        report(
            "error",
            "package.json",
            `${name} may run its install script. Give the reason in scripts/ci/review-dependencies.ts.`,
        );

// npm refuses such a package.json, and the site build runs npm. Bun installs the version of the override without a word.
const wanted = {
    ...manifest.optionalDependencies,
    ...manifest.devDependencies,
    ...manifest.dependencies,
};
for (const [name, override] of Object.entries(manifest.overrides ?? {})) {
    const version = typeof override === "string" ? override : override["."];
    const forced = version?.startsWith("$") ? (wanted[version.slice(1)] ?? "no version") : version;
    if (forced === "no version")
        report(
            "error",
            "package.json",
            `overrides sets ${name} to ${version}, which is no dependency.`,
        );
    else if (wanted[name] && forced && forced !== "*" && forced !== wanted[name])
        report(
            "error",
            "package.json",
            `overrides holds ${name} at ${forced}, and the dependency asks for ${wanted[name]}. Write "$${name}" as the override, so that it follows the dependency.`,
        );
}

const addedSince = (now: string[] = [], then: string[] = []) =>
    now.filter((name) => !then.includes(name));
if (minAge < (installBefore.minimumReleaseAge ?? 0))
    report(
        "warning",
        "bunfig.toml",
        `Versions wait ${minAge / 86_400} days now. It was ${installBefore.minimumReleaseAge! / 86_400}.`,
    );
const early = addedSince(
    install.minimumReleaseAgeExcludes,
    installBefore.minimumReleaseAgeExcludes,
);
if (early.length)
    report("warning", "bunfig.toml", `New versions no longer wait for: ${early.join(", ")}.`);
const trusted = addedSince(manifest.trustedDependencies, manifestBefore.trustedDependencies);
if (trusted.length)
    report("warning", "package.json", `May now run an install script: ${trusted.join(", ")}.`);
const sources = ({ registry, scopes }: NonNullable<Bunfig["install"]>) =>
    JSON.stringify([registry, scopes]);
if (sources(install) !== sources(installBefore))
    report("warning", "bunfig.toml", "This changes the registry that packages come from.");
for (const path of await changed(":(glob)**/.npmrc"))
    report("warning", path, "This file can change the registry that packages come from.");

// Bun installs without a patch that names another version, and only prints a warning.
const installed = idsOf(after);
const patched = Object.values(manifest.patchedDependencies ?? {});
for (const id of Object.keys(manifest.patchedDependencies ?? {}))
    if (!installed.has(id))
        report("error", "package.json", `The patch for ${id} is not used: ${versionsOf(id)}.`);
for (const path of (await $`git ls-files -z -- patches`.quiet().text()).split("\0")) {
    if (!path.endsWith(".patch")) continue;
    const id = path.slice("patches/".length, -".patch".length).replaceAll("%2F", "/");
    if (!patched.includes(path))
        report("error", path, "This patch is not used: patchedDependencies does not name it.");
    else if (/.@\d/.test(id) && !installed.has(id))
        report("error", path, `This patch is for another version: ${versionsOf(id)}.`);
}

const patches = await changed("patches", ...patched);
for (const path of patches)
    report(
        "warning",
        path,
        "This patch changes the code of a dependency. Read it like source code.",
    );

const summary = [
    `Packages added or updated: ${added.length}. Patches changed: ${patches.length}.`,
    ...(rows.length
        ? ["", "| Package | Licence | Days old | Notes |", "| --- | --- | --- | --- |"]
        : []),
    ...rows.sort(),
].join("\n");
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) await Bun.write(process.env.GITHUB_STEP_SUMMARY, summary);
if (failed) process.exit(1);
