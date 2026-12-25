import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import {
    appendFileSync,
    chmodSync,
    copyFileSync,
    lstatSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const LINK = "http://localhost:8080/setup#";

// The app the script waits for and asks, and a `docker` that only prints the log.
let instance: object | null = {};
const CREATED = "[uptime] Created the first user ada@example.com";
let server: ReturnType<typeof Bun.serve>;
let bin: string;
const made: string[] = [];
const tmp = () => {
    const dir = mkdtempSync(join(tmpdir(), "wakebird-install-"));
    made.push(dir);
    return dir;
};

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        fetch: (request) =>
            new URL(request.url).pathname === "/_health"
                ? Response.json({ status: "ok" })
                : instance
                  ? Response.json(instance)
                  : new Response("starting", { status: 503 }),
    });
    bin = tmp();
    writeFileSync(
        join(bin, "docker"),
        `#!/bin/sh
case "$*" in
    "compose version") eval "\${MEANWHILE:-}" ;;
    "compose pull") exit "\${PULL:-0}" ;;
    "compose logs app")
        echo "app-1  | [uptime] No account yet. Create the first one at ${LINK}old-token"
        echo "app-1  | [uptime] No account yet. Create the first one at ${LINK}new_Token-1"
        echo "app-1  | $APP_LOG" ;;
esac
`,
    );
    chmodSync(join(bin, "docker"), 0o755);
});
afterAll(async () => {
    await server.stop(true);
    for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

async function install(env: Record<string, string> = {}, dir = tmp()) {
    const child = Bun.spawn(["sh", join(root, "scripts/install.sh")], {
        env: {
            PATH: `${bin}:${process.env.PATH}`,
            HOME: dir,
            WAKEBIRD_DIR: dir,
            WAKEBIRD_URL: `file://${root}/docker`,
            PORT: String(server.port),
            ...env,
        },
        // No controlling terminal, so the script asks nothing.
        detached: true,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
    ]);
    expect({ code, err }).toEqual({ code: 0, err: "" });
    return { out, dir, env: readFileSync(join(dir, ".env"), "utf8") };
}

// One test runs the script up to eleven times, and each run starts dozens of processes.
setDefaultTimeout(30_000);

describe("install.sh", () => {
    it("asks for no account and prints the newest setup link on a new install", async () => {
        instance = { setupNeeded: true };
        const { out, env } = await install();
        expect(out).toContain(`${LINK}new_Token-1`);
        expect(out).not.toContain("old-token");
        expect(out).not.toContain("Sign in as");
        expect(env).toContain("ADMIN_EMAIL=''\nADMIN_PASSWORD=''\n");
    });

    it("prints no link when there is an account, even with an old one in the log", async () => {
        instance = { setupNeeded: true };
        const first = await install();
        instance = { setupNeeded: false };
        const again = await install({}, first.dir);
        expect(again.out).not.toContain("/setup#");
        expect(again.out).toContain("Wakebird is running at");
        const secret = /^AUTH_SECRET=.*$/m;
        expect(again.env.match(secret)![0]).toBe(first.env.match(secret)![0]);
    });

    it("keeps the admin variables of a script and of an existing .env", async () => {
        instance = { setupNeeded: false };
        const first = await install({
            ADMIN_EMAIL: "ada@example.com",
            ADMIN_PASSWORD: "correct horse battery",
            ADMIN_ORG_NAME: "Acme",
        });
        const kept =
            "ADMIN_EMAIL='ada@example.com'\nADMIN_PASSWORD='correct horse battery'\nADMIN_ORG_NAME='Acme'\n";
        expect(first.env).toContain(kept);
        expect(first.out).toContain("Sign in as ada@example.com");
        expect(first.out).not.toContain("correct horse");
        expect((await install({}, first.dir)).env).toContain(kept);
    });

    it("leaves an .env that needs no change as it is, byte for byte", async () => {
        instance = { setupNeeded: false };
        const { dir } = await install();
        const file = join(dir, ".env");
        const own = [
            "",
            "# Ours: read before you change it. It's $5 `date` \\",
            "COMPOSE_FILE=compose.yml:compose.extra.yml",
            "  export  PROXY_TOKEN = a#b $HOME # staff, $5 each",
            "PLAIN=$(touch pwned)`touch pwned`\\n%s*",
            `SINGLE='a"b$c\\'d' # note`,
            'DOUBLE="a\\"b\'$${c}"',
            "YAML: 'style'",
            "INHERITED",
            "WINDOWS=1\r",
            // Names inside a value over two lines set nothing.
            'CERT="-----BEGIN-----',
            "BASE_URL=https://wrong.example.com",
            '  # not a comment \\"',
            'PORT=1"',
            "OIDC_ISSUER=https://id.example.com/realms/a",
            'OIDC_NAME="Acme ID" # costs $5',
            "PASSWORD_SIGN_IN='off'",
            "export SSO_ALLOWED_DOMAINS = example.com # staff, $5 each",
            "OIDC_CLIENT_SECRET=a#b",
            `GITHUB_CLIENT_SECRET='"quoted"'`,
            'GOOGLE_CLIENT_SECRET="a\\"b" # costs $5',
            "BACKUP_S3_REGION=eu-west-1",
            "BACKUP_KEEP_DAILY= 7 ",
            "",
        ].join("\n");
        appendFileSync(file, own);
        const before = readFileSync(file, "utf8");
        expect((await install({}, dir)).env).toBe(before);
        expect(readdirSync(dir).sort()).toEqual([".env", "compose.yml"]);
    });

    it("changes only the line of a setting that has a new value, and adds a new one at the end", async () => {
        instance = { setupNeeded: false };
        const dir = tmp();
        const lines = (issuer: string, domains: string) => [
            "MINE='1' # first",
            "OIDC_ISSUER=https://old.example.com",
            "AUTH_SECRET: 'secret of thirty-two characters!'",
            `PORT='${server.port}'`,
            "BASE_URL=https://uptime.example.com",
            "POSTGRES_PASSWORD=pw",
            issuer,
            domains,
            "# last, and no line break",
        ];
        const before = lines(
            "OIDC_ISSUER=https://id.example.com # ours",
            'SSO_ALLOWED_DOMAINS="a.example,\nb.example"',
        );
        writeFileSync(join(dir, ".env"), before.join("\n"));
        const { env } = await install(
            {
                OIDC_ISSUER: "https://new.example.com/$1&\\2",
                SSO_ALLOWED_DOMAINS: "c.example",
                OIDC_NAME: "Acme $ID",
            },
            dir,
        );
        const after = lines(
            "OIDC_ISSUER='https://new.example.com/$1&\\2'",
            "SSO_ALLOWED_DOMAINS='c.example'",
        );
        expect(env).toBe([...after, "OIDC_NAME='Acme $ID'", ""].join("\n"));
        expect((await install({}, dir)).env).toBe(env);
    });

    it("stops at a quote with no end, names the setting and not its value", async () => {
        const { dir } = await install();
        const file = join(dir, ".env");
        for (const quote of ["'", '"']) {
            writeFileSync(file, `BASE_URL=http://a.test\nTOKEN=${quote}hunter2\nPORT=1\n`);
            const before = readFileSync(file, "utf8");
            const failed = await install({}, dir).catch((error: Error) => error.message);
            expect(failed).toContain("the value of TOKEN on line 2 has no closing quote");
            expect(failed).not.toContain("hunter2");
            expect(readFileSync(file, "utf8")).toBe(before);
        }
    });

    it("saves nothing when .env is changed during the questions", async () => {
        instance = { setupNeeded: false };
        const { dir } = await install();
        const file = join(dir, ".env");
        const before = readFileSync(file, "utf8");
        const MEANWHILE = "sed 1d .env > changed; cat changed > .env";
        await expect(install({ MEANWHILE, OIDC_NAME: "Acme" }, dir)).rejects.toThrow(
            "was changed while this ran, so nothing was saved",
        );
        expect(readFileSync(file, "utf8")).toBe(before.slice(before.indexOf("\n") + 1));
        expect(readdirSync(dir).sort()).toEqual([".env", "changed", "compose.yml"]);
    });

    it("lets one run at a time into a folder, and tidies up when it is stopped", async () => {
        instance = { setupNeeded: false };
        const { dir, env } = await install();
        const both = await Promise.allSettled([
            install({ OIDC_NAME: "Acme" }, dir),
            install({ OIDC_NAME: "Acme", MEANWHILE: "sleep 1" }, dir),
        ]);
        expect(both.map((run) => run.status).sort()).toEqual(["fulfilled", "rejected"]);
        const refused = both.find((run) => run.status === "rejected")!;
        expect(String(refused.reason)).toContain("Another install is running in");
        expect(String(refused.reason)).toContain("rm -r .install.lock");
        expect(readFileSync(join(dir, ".env"), "utf8")).toBe(
            env.replace("OIDC_NAME=''", "OIDC_NAME='Acme'"),
        );
        await expect(install({ MEANWHILE: "kill $PPID" }, dir)).rejects.toThrow('"code": 143');
        expect(readdirSync(dir).sort()).toEqual([".env", "compose.yml"]);
    });

    it("needs no right to write an .env that stays the same, and says so when it does", async () => {
        instance = { setupNeeded: false };
        const { dir, env } = await install();
        chmodSync(join(dir, ".env"), 0o400);
        expect((await install({}, dir)).out).toContain("Nothing to change in");
        // Root may write to it all the same.
        if (process.getuid?.() !== 0)
            await expect(install({ OIDC_NAME: "Acme" }, dir)).rejects.toThrow("is read-only");
        else return;
        expect(readFileSync(join(dir, ".env"), "utf8")).toBe(env);
        expect(readdirSync(dir).sort()).toEqual([".env", "compose.yml"]);
    });

    it("reads the first line behind a byte order mark", async () => {
        instance = { setupNeeded: false };
        const { dir } = await install();
        const file = join(dir, ".env");
        writeFileSync(
            file,
            "\uFEFFAUTH_SECRET='old'\nBASE_URL=http://a.test\nPOSTGRES_PASSWORD=pw\n",
        );
        const { env } = await install({}, dir);
        expect(env).toStartWith("AUTH_SECRET='old'\n");
        expect(env.match(/AUTH_SECRET/g)).toHaveLength(1);
    });

    it("stops at a second setting on one line", async () => {
        const { dir } = await install();
        const file = join(dir, ".env");
        for (const before of [
            "OIDC_NAME='a' AUTH_SECRET='hunter2'\n",
            "OIDC_NAME=\"a\nb\" AUTH_SECRET='hunter2'\n",
        ]) {
            writeFileSync(file, before);
            const failed = await install({ OIDC_NAME: "b" }, dir).catch((e: Error) => e.message);
            expect(failed).toContain(
                "the value of OIDC_NAME on line 1 has more behind its closing quote",
            );
            expect(failed).not.toContain("hunter2");
            expect(readFileSync(file, "utf8")).toBe(before);
        }
    });

    it("writes through a link, and keeps the rights on the file", async () => {
        instance = { setupNeeded: false };
        const { dir } = await install();
        const file = join(dir, ".env");
        expect(statSync(file).mode & 0o777).toBe(0o600);
        const kept = join(tmp(), "wakebird.env");
        renameSync(file, kept);
        chmodSync(kept, 0o640);
        symlinkSync(kept, file);
        await install({ OIDC_NAME: "Acme" }, dir);
        expect(lstatSync(file).isSymbolicLink()).toBe(true);
        expect(readFileSync(kept, "utf8")).toContain("OIDC_NAME='Acme'\n");
        expect(statSync(kept).mode & 0o777).toBe(0o640);
    });

    it("stops when an earlier run left the only full copy, and says where it is", async () => {
        instance = { setupNeeded: false };
        const { dir, env } = await install();
        const file = join(dir, ".env");
        writeFileSync(file, env.slice(0, 200));
        writeFileSync(`${file}.new`, env);
        await expect(install({}, dir)).rejects.toThrow(`All of them are in ${file}.new.`);
        expect(readFileSync(file, "utf8")).toBe(env.slice(0, 200));
        expect(readFileSync(`${file}.new`, "utf8")).toBe(env);
        renameSync(`${file}.new`, file);
        expect((await install({}, dir)).env).toBe(env);
    });

    it("drops the pin on the old name once a version is chosen", async () => {
        instance = { setupNeeded: false };
        const { dir } = await install();
        appendFileSync(join(dir, ".env"), "UPTIME_KIT_VERSION=0.1.3\n");
        await expect(install({}, dir)).rejects.toThrow("pinned to Uptime Kit 0.1.3");
        const { env } = await install({ WAKEBIRD_VERSION: "latest" }, dir);
        expect(env).toContain("WAKEBIRD_VERSION='latest'\nUPTIME_KIT_VERSION=''\n");
    });

    it("says once that saved backup limits start to count, before it starts the app", async () => {
        instance = { setupNeeded: false };
        const compose = readFileSync(join(root, "docker/compose.yml"), "utf8");
        const older = compose.replace(/.*BACKUP_KEEP_.*\n/g, "");
        const said = (out: string) => out.match(/^BACKUP_KEEP_.*$/gm) ?? [];
        const line = (what: string) =>
            `${what} counts from now on: the next backup deletes older ones.`;
        const upgrade = async (env: Record<string, string>, from: string | null = older) => {
            const dir = tmp();
            if (from !== null) writeFileSync(join(dir, "compose.yml"), from);
            return install({ BACKUP_S3_BUCKET: "backups", ...env }, dir);
        };
        const first = await upgrade({ BACKUP_KEEP_DAILY: "7", BACKUP_KEEP_MONTHLY: "1" });
        expect(said(first.out)).toEqual([
            line("BACKUP_KEEP_DAILY=7"),
            line("BACKUP_KEEP_MONTHLY=1"),
        ]);
        expect(first.out.indexOf("counts from now on")).toBeLessThan(
            first.out.indexOf("Waiting for Wakebird to start"),
        );
        expect(said((await install({}, first.dir)).out)).toEqual([]);
        // The app takes the default for a number it cannot use, and the default deletes nothing new.
        for (const keep of ["30", "90", "0", "-1", "week", ""])
            expect(said((await upgrade({ BACKUP_KEEP_DAILY: keep })).out)).toEqual([]);
        expect(said((await upgrade({ BACKUP_KEEP_MONTHLY: "12" })).out)).toEqual([]);
        // Without older backups there is nothing to lose.
        const few = { BACKUP_KEEP_DAILY: "7" };
        expect(said((await upgrade(few, null)).out)).toEqual([]);
        expect(said((await upgrade({ ...few, BACKUP_S3_BUCKET: "" })).out)).toEqual([]);
    });

    it("lets monitors reach private addresses only when .env says 1", async () => {
        instance = { setupNeeded: false };
        for (const [written, kept] of [
            ["1", "1"],
            ["0", "''"],
            ["no", "''"],
        ] as const) {
            const { dir } = await install();
            appendFileSync(join(dir, ".env"), `UPTIME_ALLOW_PRIVATE_TARGETS=${written}\n`);
            const { env } = await install({}, dir);
            expect(env).toEndWith(`\nUPTIME_ALLOW_PRIVATE_TARGETS=${kept}\n`);
        }
    });

    it("stops at a $ that Compose would fill in, and leaves the file alone", async () => {
        instance = { setupNeeded: false };
        const { dir } = await install();
        const file = join(dir, ".env");
        appendFileSync(file, 'OIDC_CLIENT_SECRET="a$b"\n');
        const before = readFileSync(file, "utf8");
        await expect(install({}, dir)).rejects.toThrow("OIDC_CLIENT_SECRET");
        expect(readFileSync(file, "utf8")).toBe(before);
        writeFileSync(file, before.replace('"a$b"', "'a$b'"));
        expect((await install({}, dir)).env).toContain("OIDC_CLIENT_SECRET='a$b'");
    });

    it("stops at a value over two lines, and leaves the file alone", async () => {
        instance = { setupNeeded: false };
        for (const written of ['OIDC_NAME="Acme\nID"\n', "OIDC_NAME='Acme\nID'\n"]) {
            const { dir } = await install();
            const file = join(dir, ".env");
            appendFileSync(file, written);
            const before = readFileSync(file, "utf8");
            await expect(install({}, dir)).rejects.toThrow("OIDC_NAME");
            expect(readFileSync(file, "utf8")).toBe(before);
        }
    });

    it("does not call a server old that did not say what it is", async () => {
        instance = null;
        const { out } = await install();
        expect(out).toContain("Wakebird is running at");
        expect(out).not.toContain("This version has no setup page");
    });

    it("stops when the image cannot be fetched, and does not call the old app upgraded", async () => {
        instance = { setupNeeded: false };
        await expect(install({ PULL: "1" })).rejects.toThrow('"code": 1');
    });

    it("prints no password that the server would refuse", async () => {
        instance = { setupNeeded: false };
        const { out } = await install({
            ADMIN_EMAIL: "ada@example.com",
            PASSWORD_SIGN_IN: "off",
            APP_LOG: CREATED,
        });
        expect(out).toMatch(/Sign in as ada@example\.com$/m);
    });

    it("passes every sign-in setting through to the app", () => {
        const read = (path: string) => readFileSync(join(root, path), "utf8");
        const keys = new Set(read("src/sso.ts").match(/(?<=")(OIDC|SSO|PASSWORD)_[A-Z_]+(?=")/g)!);
        for (const provider of ["GOOGLE", "GITHUB"])
            for (const part of ["ID", "SECRET"]) keys.add(`${provider}_CLIENT_${part}`);
        expect(keys.size).toBe(13);
        for (const key of keys) {
            expect(read("docker/compose.yml")).toContain(`${key}: \${${key}:-}`);
            expect(read("scripts/install.sh")).toContain(`${key}='$${key}'`);
            expect(read("web/docs.ts")).toContain(key);
        }
    });

    it("makes a password for a script that sets only the email", async () => {
        instance = { setupNeeded: false };
        const { out, env } = await install({ ADMIN_EMAIL: "ada@example.com", APP_LOG: CREATED });
        const password = /^ADMIN_PASSWORD='(.{20})'$/m.exec(env)?.[1];
        expect(out).toContain(`Sign in as ada@example.com with the password ${password}`);
    });

    it("prints no made-up password when there was an account already", async () => {
        instance = { setupNeeded: false };
        const { out } = await install({ ADMIN_EMAIL: "ada@example.com" });
        expect(out).toContain("There is an account already");
        expect(out).not.toContain("with the password");
    });

    it("waits for the app when PORT names an address and a proxy is set", async () => {
        instance = { setupNeeded: true };
        const { out, env } = await install({
            PORT: `127.0.0.1:${server.port}`,
            http_proxy: "http://127.0.0.1:1",
        });
        expect(out).toContain(`${LINK}new_Token-1`);
        expect(env).toContain(`BASE_URL='http://localhost:${server.port}'`);
        // 127.1 is this machine too, and stands in for an address on the network.
        const other = await install({ PORT: `127.1:${server.port}` });
        expect(other.env).toContain(`BASE_URL='http://127.1:${server.port}'`);
    });

    const FOLDER = "ada's wakebird";
    // The line it prints is run as it is: a variable in front of curl would never reach the script.
    const printedCommand = async (output: string, dir: string) => {
        const command = /^ *(curl .* sh)$/m.exec(output)![1]!;
        const child = Bun.spawn(["sh", "-c", command], {
            env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, PORT: String(server.port) },
            detached: true,
            stdin: "ignore",
            stdout: "pipe",
        });
        expect(await child.exited).toBe(0);
        return readFileSync(join(dir, FOLDER, ".env"), "utf8");
    };
    it("prints a whole command to an install pinned to the old name", async () => {
        const child = Bun.spawn(["sh", join(root, "scripts/install.sh")], {
            env: { PATH: process.env.PATH!, HOME: tmp(), UPTIME_KIT_VERSION: "0.1.3" },
            stdin: "ignore",
            stderr: "pipe",
        });
        expect(await child.exited).toBe(1);
        expect(await new Response(child.stderr).text()).toContain(
            "curl -fsSL https://wakebird.dev/install.sh | WAKEBIRD_VERSION=latest sh",
        );
    });

    const site = () => {
        const dir = tmp();
        copyFileSync(join(root, "scripts/install.sh"), join(dir, "install.sh"));
        copyFileSync(join(root, "docker/compose.yml"), join(dir, "compose.yml"));
        return `file://${dir}`;
    };

    it("prints a command that works for an image with no setup page", async () => {
        instance = { edition: "self-hosted" };
        const home = tmp();
        const first = await install({ WAKEBIRD_URL: site(), HOME: home }, join(home, FOLDER));
        expect(first.env).toContain("ADMIN_EMAIL=''");
        expect(await printedCommand(first.out, home)).toContain("ADMIN_EMAIL='you@example.com'");
    });
});
