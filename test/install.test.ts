import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const LINK = "http://localhost:8080/setup#";

// The app the script waits for and asks, and a `docker` that only prints the log.
let instance: object = {};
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
                : Response.json(instance),
    });
    bin = tmp();
    writeFileSync(
        join(bin, "docker"),
        `#!/bin/sh
case "$*" in
    "compose logs app")
        echo "app-1  | [uptime] No account yet. Create the first one at ${LINK}old-token"
        echo "app-1  | [uptime] No account yet. Create the first one at ${LINK}new_Token-1" ;;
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

    it("makes a password for a script that sets only the email", async () => {
        instance = { setupNeeded: false };
        const { out, env } = await install({ ADMIN_EMAIL: "ada@example.com" });
        const password = /^ADMIN_PASSWORD='(.{20})'$/m.exec(env)?.[1];
        expect(out).toContain(`Sign in as ada@example.com with the password ${password}`);
    });

    it("says what to do with an image that has no setup page", async () => {
        instance = { edition: "self-hosted" };
        expect((await install()).out).toContain("run this again with ADMIN_EMAIL=");
    });
});
