/** Where the server runs while `scripts/smoke.ts` uses it: as the image in Docker, or as a compiled file right here. */
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { $ } from "bun";

type Env = Record<string, string>;

export interface App {
    log: () => Promise<string>;
    /** Asks it to stop as Docker does: SIGTERM, and SIGKILL after ten seconds. Gives back the exit code. */
    stop: () => Promise<number>;
}

export interface Place {
    origin: string;
    /** The name under which the server finds this script. */
    here: string;
    /** The address of the server for another one like it. */
    server: string;
    /** A name that a DNS server without a way to the internet answers. */
    dnsName?: string;
    /** For `here` and the database. Nobody trusts it who is not told to. */
    certificate: { cert: string; key: string };
    start: (build: string, env: Env) => Promise<App>;
    startWorker: (build: string, env: Env) => Promise<App>;
    sql: (query: string) => Promise<string>;
    cleanUp: () => Promise<void>;
}

const PORT = process.env.SMOKE_PORT ?? "18080";
const origin = `http://localhost:${PORT}`;
const STOP_SECONDS = 10;

export async function until(what: string, ready: () => Promise<boolean> | boolean, seconds = 60) {
    for (const end = Date.now() + seconds * 1000; Date.now() < end; await Bun.sleep(100))
        if (await Promise.resolve(ready()).catch(() => false)) return;
    throw new Error(`Waited ${seconds} seconds for ${what}`);
}

const healthy = async () =>
    (await fetch(`${origin}/_health`, { signal: AbortSignal.timeout(2000) })).ok;
async function started(run: () => App | Promise<App>) {
    if (await healthy().catch(() => false)) throw new Error(`Another server runs on ${origin}`);
    const app = await run();
    await until("the app to start", healthy, 30).catch(async (error) => {
        console.error(await app.log());
        throw error;
    });
    return app;
}

async function newFolder(...names: string[]) {
    const folder = mkdtempSync(join(tmpdir(), "wakebird-smoke-"));
    const alternatives = names.map((name) => `DNS:${name}`).join();
    await $`openssl req -x509 -newkey rsa:2048 -nodes -keyout ${folder}/key.pem -out ${folder}/cert.pem -days 30 -subj /CN=smoke -addext subjectAltName=${alternatives}`.quiet();
    const read = (name: string) => Bun.file(join(folder, name)).text();
    return { folder, certificate: { cert: await read("cert.pem"), key: await read("key.pem") } };
}

export async function docker(): Promise<Place> {
    const { folder, certificate } = await newFolder("host.docker.internal", "smoke-db");
    const cleanUp = async () => {
        await $`docker rm -fv smoke-app smoke-worker smoke-db`.quiet().nothrow();
        await $`docker network rm smoke`.quiet().nothrow();
    };
    await cleanUp();
    // The app has another user than this script. The key opens nothing but this test.
    chmodSync(folder, 0o755);
    chmodSync(join(folder, "key.pem"), 0o644);
    // Over the network, this database takes only encrypted connections.
    await Bun.write(
        join(folder, "pg_hba.conf"),
        "local all all trust\nhostssl all all all scram-sha-256\n",
    );
    const start =
        "install -o postgres -g postgres -m 600 /smoke/key.pem /tmp/key.pem && exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/smoke/cert.pem -c ssl_key_file=/tmp/key.pem -c hba_file=/smoke/pg_hba.conf";
    await $`docker network create smoke`.quiet();
    await $`docker run -d --name smoke-db --network smoke -v ${folder}:/smoke:ro -e POSTGRES_PASSWORD=smoke --entrypoint bash postgres:17 -c ${start}`.quiet();
    await until("Postgres", async () => {
        const ready = await $`docker exec smoke-db pg_isready -h 127.0.0.1`.quiet().nothrow();
        return ready.exitCode === 0;
    });

    const run = async (name: string, image: string, env: Env, options: string[] = []) => {
        const given = Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
        await $`docker rm -f ${name}`.quiet().nothrow();
        await $`docker run -d --name ${name} --network smoke --add-host=host.docker.internal:host-gateway -v ${folder}:/smoke:ro -e NODE_EXTRA_CA_CERTS=/smoke/cert.pem ${options} ${given} ${image}`.quiet();
        return {
            log: () => $`docker logs ${name} 2>&1`.quiet().nothrow().text(),
            stop: async () => {
                await $`docker stop -t ${STOP_SECONDS} ${name}`.quiet();
                return Number(await $`docker inspect -f {{.State.ExitCode}} ${name}`.text());
            },
        };
    };
    return {
        origin,
        here: "host.docker.internal",
        server: "http://smoke-app:8080",
        dnsName: "smoke-db",
        certificate,
        start: (image, env) => {
            const DATABASE_URL = "postgresql://postgres:smoke@smoke-db:5432/postgres?ssl=true";
            return started(() =>
                run("smoke-app", image, { DATABASE_URL, ...env }, ["-p", `${PORT}:8080`]),
            );
        },
        startWorker: (image, env) => run("smoke-worker", image, env),
        sql: (query) => $`docker exec smoke-db psql -U postgres -qAtc ${query}`.quiet().text(),
        cleanUp: async () => {
            await cleanUp();
            rmSync(folder, { recursive: true, force: true });
        },
    };
}

/** `databaseUrl` names a database that this makes and deletes, so its name must have "smoke" in it. */
export async function compiled(databaseUrl: string): Promise<Place> {
    const name = new URL(databaseUrl).pathname.slice(1);
    if (!/^[a-z0-9_]*smoke[a-z0-9_]*$/.test(name))
        throw new Error(
            `The database is deleted, so its name must be lowercase with "smoke" in it, not ${name}`,
        );
    const server = new URL(databaseUrl);
    server.pathname = "/postgres";
    const psql = (url: string, query: string) => $`psql ${url} -qAtc ${query}`.quiet().text();
    const drop = () => psql(server.href, `drop database if exists ${name} with (force)`);
    await drop();
    await psql(server.href, `create database ${name}`);
    const { folder, certificate } = await newFolder("localhost");

    const running = new Set<Bun.Subprocess>();
    const run = (what: string, file: string, env: Env): App => {
        const log = Bun.file(join(folder, `${what}.log`));
        const root = resolve(dirname(file), "..");
        const child = Bun.spawn([resolve(file)], {
            cwd: folder,
            env: {
                PATH: process.env.PATH ?? "",
                HOME: folder,
                NODE_ENV: "production",
                NODE_EXTRA_CA_CERTS: join(folder, "cert.pem"),
                PORT,
                DATABASE_URL: databaseUrl,
                UPTIME_EDITION: "self-hosted",
                UPTIME_STATIC_DIR: join(root, "dist"),
                UPTIME_MIGRATIONS_DIR: join(root, "drizzle"),
                ...env,
            },
            stdout: log,
            stderr: Bun.file(join(folder, `${what}.err`)),
        });
        running.add(child);
        return {
            log: async () =>
                (await log.text()) + (await Bun.file(join(folder, `${what}.err`)).text()),
            stop: async () => {
                child.kill("SIGTERM");
                const killer = setTimeout(() => child.kill("SIGKILL"), STOP_SECONDS * 1000);
                const code = await child.exited;
                clearTimeout(killer);
                return code;
            },
        };
    };
    return {
        origin,
        here: "localhost",
        server: origin,
        certificate,
        start: (file, env) => started(() => run("app", file, env)),
        startWorker: async (file, env) => run("worker", file, env),
        sql: (query) => psql(databaseUrl, query),
        cleanUp: async () => {
            for (const child of running) child.kill("SIGKILL");
            await Promise.all([...running].map((child) => child.exited));
            await drop();
            rmSync(folder, { recursive: true, force: true });
        },
    };
}
