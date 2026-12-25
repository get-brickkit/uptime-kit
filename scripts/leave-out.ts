import { resolve } from "node:path";
import type { BunPlugin } from "bun";

/**
 * Parts of our dependencies that Wakebird never runs but that the bundler cannot see are unused. The server is compiled
 * to machine code, so each of them costs three to ten times the size of its source.
 *
 * A part that is left out throws when something calls it, so a new use shows up the first time it runs. To use one,
 * delete its line.
 */
const LEFT_OUT: Record<string, RegExp> = {
    // The database is always Postgres. Brick reads these for apps on SQLite.
    "drizzle-orm for SQLite":
        /\/drizzle-orm\/(effect-sqlite-bun\/(session|codecs)|sqlite-core\/((async\/|effect\/)?index|effect\/session))\.js$/,
    // Drizzle names every column type in one object. Our tables have none of these.
    "drizzle-orm's column type":
        /\/drizzle-orm\/pg-core\/columns\/((postgis|vector)_extension\/\w+|line|point|cidr|inet|macaddr8?|interval)\.js$/,
    // Brick's `telemetry.otlp`, which the app does not set.
    "OTLP export": /\/effect\/dist\/observability\/(OtlpTracer|OtlpSerialization)\.js$/,
    // better-auth's database for an app that has none.
    "better-auth's memory adapter": /\/@better-auth\/memory-adapter\/dist\/index\.mjs$/,
    // Mails are plain text, with no attachment, no content from a URL, no DKIM key and no named provider.
    "nodemailer's DKIM": /\/nodemailer\/dist\/esm\/dkim\/index\.js$/,
    "nodemailer's fetch": /\/nodemailer\/dist\/esm\/fetch\/index\.js$/,
    "nodemailer's file types": /\/nodemailer\/dist\/esm\/mime-funcs\/mime-types\.js$/,
    "nodemailer's providers": /\/nodemailer\/dist\/esm\/well-known\/index\.js$/,
    // Zod gives every schema a method that prints it as JSON Schema. Brick prints ours from Effect's schemas.
    "zod's JSON Schema": /\/zod\/v4\/core\/json-schema-processors\.js$/,
};

/** Modules with a smaller equal: from the package itself, or written here for the settings we use. */
const INSTEAD: [filter: RegExp, source: string][] = [
    // Single sign-on offers these two of better-auth's 35 or so. Any string is valid in the list, with it or without it.
    [
        /\/@better-auth\/core\/dist\/social-providers\/index\.mjs$/,
        `import * as z from "zod";
         import { github } from "./github.mjs";
         import { getGooglePublicKey, google, isGoogleHostedDomainAllowed, verifyGoogleIdToken } from "./google.mjs";
         export { getGooglePublicKey, github, google, isGoogleHostedDomainAllowed, verifyGoogleIdToken };
         export const socialProviders = { github, google }, socialProviderList = Object.keys(socialProviders);
         export const SocialProviderListEnum = z.enum(socialProviderList).or(z.string());`,
    ],
    // Off unless an app turns it on.
    [
        /\/@better-auth\/telemetry\/dist\/(node|index)\.mjs$/,
        `export const createTelemetry = async () => ({ publish: async () => {} });`,
    ],
    // The rest of "zod's JSON Schema" above: these two are called for every schema, to make the method.
    [
        /\/zod\/v4\/core\/to-json-schema\.js$/,
        `const absent = () => { throw new Error("Wakebird is built without zod's JSON Schema"); };
         export const createToJSONSchemaMethod = () => absent, createStandardJSONSchemaMethod = () => absent;
         export { absent as initializeContext, absent as handleUnrepresentable, absent as processSchema, absent as process, absent as extractDefs, absent as finalize };`,
    ],
    ...[
        [
            "team",
            "opts?.teams?.enabled",
            "addTeamMember, createTeam, listOrganizationTeams, listTeamMembers, listUserTeams, removeTeam, removeTeamMember, setActiveTeam, updateTeam",
        ],
        [
            "access-control",
            "opts?.dynamicAccessControl?.enabled",
            "createOrgRole, deleteOrgRole, getOrgRole, listOrgRoles, updateOrgRole",
        ],
    ].map(([file, enabled, names]): [RegExp, string] => [
        new RegExp(`/better-auth/dist/plugins/organization/routes/crud-${file}\\.mjs$`),
        // The plugin makes these routes for every app, and adds them only to one that turned them on.
        `const route = (opts) => { if (${enabled}) throw new Error("Wakebird is built without the ${file} routes of better-auth"); };
         export { ${names!
             .split(", ")
             .map((name) => `route as ${name}`)
             .join(", ")} };`,
    ]),
];

const modules = resolve(import.meta.dir, "../node_modules");
const ALIAS: [filter: RegExp, file: string][] = [
    // The CommonJS build, which Bun picks, cannot be tree shaken.
    [/^tslib$/, "tslib/tslib.es6.mjs"],
    // The build for browsers and workers, without OpenTelemetry, which nothing here collects.
    [
        /^@better-auth\/core\/instrumentation$/,
        "@better-auth/core/dist/instrumentation/pure.index.mjs",
    ],
];

/**
 * What Brick imports when it opens a database, by name. This server always opens one, and an `import()` makes the
 * bundler wrap the module and all it imports in functions, which the compiler makes larger code from.
 */
const AT_START: Record<string, string[]> = {
    "@effect/sql-pg/PgClient": ["PgClient", "layer"],
    "drizzle-orm/effect-postgres/session": ["EffectPgSession"],
    "drizzle-orm/effect-postgres/codecs": ["effectPgCodecs"],
    "drizzle-orm/pg-core/effect": ["PgEffectDatabase"],
    "drizzle-orm/migrator": ["readMigrationFiles"],
    "drizzle-orm/pg-core/effect/session": ["migrate"],
};
const importAtStart = (source: string) =>
    Object.entries(AT_START).reduce((code, [module, names], i) => {
        const call = `import("${module}")`;
        if (!code.includes(call))
            throw new Error(`scripts/leave-out.ts: Brick no longer has ${call}`);
        const imported = names.map((name) => `${name} as start${i}_${name}`).join(", ");
        const object = names.map((name) => `${name}: start${i}_${name}`).join(", ");
        return `import { ${imported} } from "${module}";\n${code.replaceAll(call, `Promise.resolve({ ${object} })`)}`;
    }, source);

/**
 * Every name the module exports, as a function that throws. Brick reads two at load: `SQLiteTable`, for drizzle's
 * `is`, and `SQLiteDialect`, which it makes one of.
 */
const absent = (what: string, source: string) => {
    const names = new Bun.Transpiler({ loader: "js" }).scan(source).exports;
    return [
        // Marked as pure below, so the bundler drops the names that nobody imports.
        `const absent = (name) => Object.assign(
             function () {
                 if (name !== "SQLiteDialect") throw new Error(${JSON.stringify(`Wakebird is built without ${what}: see scripts/leave-out.ts`)});
             },
             { [Symbol.for("drizzle:entityKind")]: "absent " + name },
         );`,
        ...names.map(
            (name, i) =>
                `const absent${i} = /* @__PURE__ */ absent(${JSON.stringify(name)});
                 export { absent${i} as ${name} };`,
        ),
    ].join("\n");
};

/** The files this replaces, so a test can tell that an upgrade moved one. */
export const replaced = [...Object.values(LEFT_OUT), ...INSTEAD.map(([filter]) => filter)];
export const aliased = ALIAS.map(([, file]) => resolve(modules, file));

export const leaveOut: BunPlugin = {
    name: "wakebird:leave-out",
    setup(build) {
        for (const [filter, file] of ALIAS)
            build.onResolve({ filter }, () => ({ path: resolve(modules, file) }));
        for (const [filter, contents] of INSTEAD)
            build.onLoad({ filter }, () => ({ contents, loader: "js" }));
        build.onLoad({ filter: /\/@brickkit\/core\/dist\/index\.js$/ }, async ({ path }) => ({
            contents: importAtStart(await Bun.file(path).text()),
            loader: "js",
        }));
        for (const [what, filter] of Object.entries(LEFT_OUT))
            build.onLoad({ filter }, async ({ path }) => ({
                contents: absent(what, await Bun.file(path).text()),
                loader: "js",
            }));
    },
};
