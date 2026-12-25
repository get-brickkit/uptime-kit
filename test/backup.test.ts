import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import {
    backupDatabase,
    backupName,
    backupsOn,
    backupsToPrune,
    decryptBackup,
    parseBackupKey,
    pgEnv,
} from "../src/backup";

const databaseUrl = process.env.TEST_DATABASE_URL;
const canDump = Boolean(databaseUrl && Bun.which("pg_dump"));

const objects = new Map<string, Uint8Array>();
const parts = new Map<string, Uint8Array[]>();
const store = Bun.serve({
    port: 0,
    fetch: async (request) => {
        const url = new URL(request.url);
        const key = decodeURIComponent(url.pathname.split("/").slice(2).join("/"));
        const q = url.searchParams;
        if (request.method === "POST" && q.has("uploads"))
            return new Response(
                `<InitiateMultipartUploadResult><UploadId>u1</UploadId></InitiateMultipartUploadResult>`,
            );
        if (request.method === "PUT" && q.has("partNumber")) {
            const list = parts.get(key) ?? [];
            list[Number(q.get("partNumber")) - 1] = await request.bytes();
            parts.set(key, list);
            return new Response(null, { headers: { etag: `"p${q.get("partNumber")}"` } });
        }
        if (request.method === "POST" && q.has("uploadId")) {
            objects.set(key, Buffer.concat(parts.get(key) ?? []));
            parts.delete(key);
            return new Response(
                `<CompleteMultipartUploadResult><ETag>"x"</ETag></CompleteMultipartUploadResult>`,
            );
        }
        if (request.method === "PUT") {
            objects.set(key, await request.bytes());
            return new Response(null, { headers: { etag: '"x"' } });
        }
        if (request.method === "DELETE") {
            objects.delete(key);
            return new Response(null, { status: 204 });
        }
        if (request.method === "GET" && q.get("list-type") === "2") {
            const prefix = q.get("prefix") ?? "";
            const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
            return new Response(
                `<ListBucketResult><IsTruncated>false</IsTruncated>${keys
                    .map((k) => `<Contents><Key>${k}</Key><Size>1</Size></Contents>`)
                    .join("")}</ListBucketResult>`,
            );
        }
        return new Response("unexpected", { status: 400 });
    },
});
afterAll(() => store.stop());
beforeEach(() => objects.clear());

const KEY = "a".repeat(64);
const env = (more: Record<string, string> = {}) => ({
    BACKUP_S3_ENDPOINT: store.url.origin,
    BACKUP_S3_BUCKET: "backups",
    BACKUP_S3_ACCESS_KEY_ID: "key",
    BACKUP_S3_SECRET_ACCESS_KEY: "secret",
    ...more,
});

describe("backups", () => {
    it("are on only with a bucket and both keys", () => {
        expect(backupsOn({})).toBe(false);
        expect(backupsOn({ BACKUP_S3_BUCKET: "b", BACKUP_S3_ACCESS_KEY_ID: "k" })).toBe(false);
        expect(backupsOn(env())).toBe(true);
    });

    it("keep the password off the command line", () => {
        expect(pgEnv("postgresql://up:p%40ss@db:6543/uptime_kit?sslmode=require")).toEqual({
            PGHOST: "db",
            PGPORT: "6543",
            PGUSER: "up",
            PGPASSWORD: "p@ss",
            PGDATABASE: "uptime_kit",
            PGSSLMODE: "require",
        });
    });

    it("gives pg_dump a root certificate when the server has to verify the database's", () => {
        const ssl = (mode: string, env = {}) => {
            const { PGSSLMODE, PGSSLROOTCERT } = pgEnv(
                `postgresql://u:p@db/app?sslmode=${mode}`,
                env,
            );
            return [PGSSLMODE, PGSSLROOTCERT];
        };
        expect(ssl("verify-full")).toEqual(["verify-full", "system"]);
        expect(ssl("verify-ca")).toEqual(["verify-full", "system"]);
        const own = { NODE_EXTRA_CA_CERTS: "/certs/db.pem" };
        expect(ssl("verify-full", own)).toEqual(["verify-full", "/certs/db.pem"]);
        expect(pgEnv("postgresql://u:p@db/app?sslmode=require", own)).not.toHaveProperty(
            "PGSSLROOTCERT",
        );
    });

    it("keep the newest of each of the last days and months", () => {
        const names = [
            "2026-10-05T00-41-00-000Z",
            "2026-11-30T06-41-00-000Z",
            "2026-12-08T00-41-00-000Z",
            "2026-12-08T06-41-00-000Z",
            "2026-12-09T00-41-00-000Z",
            "2026-12-09T06-41-00-000Z",
        ].map((t) => `uptime-kit-backups/${t}.dump`);
        expect(backupsToPrune(names, { daily: 2, monthly: 2 })).toEqual([
            names[4]!,
            names[2]!,
            names[0]!,
        ]);
    });

    it("refuse a key of the wrong size", () => {
        expect(() => parseBackupKey("short")).toThrow("32 bytes");
        expect(parseBackupKey(KEY)).toHaveLength(32);
    });

    it.skipIf(!canDump)("upload a pg_dump and prune old ones", async () => {
        const old = backupName(new Date("2026-01-01T00:00:00Z"), false);
        objects.set(old, new Uint8Array([1]));
        const name = await backupDatabase(
            databaseUrl!,
            env({ BACKUP_KEEP_DAILY: "1", BACKUP_KEEP_MONTHLY: "1" }),
        );
        // pg_dump's custom format starts with "PGDMP".
        expect(new TextDecoder().decode(objects.get(name)!.slice(0, 5))).toBe("PGDMP");
        expect(objects.has(old)).toBe(false);
    });

    it.skipIf(!canDump)("encrypt when a key is set, and decrypt back to the dump", async () => {
        const name = await backupDatabase(databaseUrl!, env({ BACKUP_ENCRYPTION_KEY: KEY }));
        expect(name.endsWith(".dump.enc")).toBe(true);
        const plain = decryptBackup(parseBackupKey(KEY), objects.get(name)!);
        expect(plain.subarray(0, 5).toString()).toBe("PGDMP");
        expect(() => decryptBackup(parseBackupKey("b".repeat(64)), objects.get(name)!)).toThrow();
    });

    it.skipIf(!Bun.which("pg_dump"))("upload nothing when the dump fails", async () => {
        await expect(backupDatabase("postgresql://u:p@localhost:1/nothing", env())).rejects.toThrow(
            "pg_dump failed",
        );
        expect(objects.size).toBe(0);
    });
});
