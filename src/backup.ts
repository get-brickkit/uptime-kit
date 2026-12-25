import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rootCertificates } from "node:tls";
import { databaseTls } from "./pg";

type Env = Record<string, string | undefined>;

const PREFIX = "uptime-kit-backups/";
const MAGIC = Buffer.from("UKBK1\n");
const IV_BYTES = 12;
const TAG_BYTES = 16;

const s3Options = (env: Env) => ({
    bucket: env.BACKUP_S3_BUCKET,
    accessKeyId: env.BACKUP_S3_ACCESS_KEY_ID,
    secretAccessKey: env.BACKUP_S3_SECRET_ACCESS_KEY,
    endpoint: env.BACKUP_S3_ENDPOINT,
    region: env.BACKUP_S3_REGION || (env.BACKUP_S3_ENDPOINT ? "auto" : undefined),
});

export const backupsOn = (env: Env = process.env) => {
    const o = s3Options(env);
    return Boolean(o.bucket && o.accessKeyId && o.secretAccessKey);
};

export function parseBackupKey(raw: string): Buffer {
    const text = raw.trim();
    const key = /^[0-9a-f]{64}$/i.test(text)
        ? Buffer.from(text, "hex")
        : /^[A-Za-z0-9+/_-]+={0,2}$/.test(text)
          ? Buffer.from(text, "base64")
          : Buffer.alloc(0);
    if (key.length !== 32)
        throw new Error("BACKUP_ENCRYPTION_KEY must be 32 bytes: openssl rand -base64 32");
    return key;
}

export const backupName = (at: Date, encrypted: boolean) =>
    `${PREFIX}${at.toISOString().replace(/[:.]/g, "-")}${encrypted ? ".dump.enc" : ".dump"}`;

export function backupsToPrune(names: readonly string[], keep: { daily: number; monthly: number }) {
    const newestFirst = [...names].sort().reverse();
    const kept = new Set<string>();
    const newestPer = (period: string, count: number) => {
        const seen = new Set<string>();
        for (const name of newestFirst) {
            const key = name.slice(PREFIX.length, PREFIX.length + period.length);
            if (seen.has(key)) continue;
            if (seen.size === count) break;
            seen.add(key);
            kept.add(name);
        }
    };
    newestPer("YYYY-MM-DD", keep.daily);
    newestPer("YYYY-MM", keep.monthly);
    return newestFirst.filter((name) => !kept.has(name));
}

/** The password goes in PGPASSWORD, not on the command line where `ps` shows it. */
export function pgEnv(url: string, tls: Record<string, string> = {}): Record<string, string> {
    const u = new URL(url);
    return {
        PGHOST: decodeURIComponent(u.hostname),
        PGPORT: u.port || "5432",
        PGUSER: decodeURIComponent(u.username),
        PGPASSWORD: decodeURIComponent(u.password),
        PGDATABASE: decodeURIComponent(u.pathname.slice(1)),
        ...tls,
    };
}

export function decryptBackup(key: Buffer, data: Uint8Array): Buffer {
    const bytes = Buffer.from(data);
    if (!bytes.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("Not a Wakebird backup");
    const iv = bytes.subarray(MAGIC.length, MAGIC.length + IV_BYTES);
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
    decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES));
    return Buffer.concat([
        decipher.update(bytes.subarray(MAGIC.length + IV_BYTES, bytes.length - TAG_BYTES)),
        decipher.final(),
    ]);
}

const positive = (value: string | undefined, fallback: number) => {
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : fallback;
};

export async function backupDatabase(databaseUrl: string, env: Env = process.env, at = new Date()) {
    const client = new Bun.S3Client(s3Options(env));
    const key = env.BACKUP_ENCRYPTION_KEY ? parseBackupKey(env.BACKUP_ENCRYPTION_KEY) : null;
    const path = join(tmpdir(), `wakebird-${at.getTime()}.dump`);
    const name = backupName(at, key !== null);
    const roots = `${path}.pem`;
    try {
        const { pgDump } = await databaseTls(databaseUrl, env);
        if (pgDump.PGSSLROOTCERT === "system" && env.NODE_EXTRA_CA_CERTS) {
            // The server trusts these beside the public ones, and pg_dump takes one file.
            const extra = await Bun.file(env.NODE_EXTRA_CA_CERTS).text();
            await Bun.write(roots, [...rootCertificates, extra].join("\n"));
            pgDump.PGSSLROOTCERT = roots;
        }
        const dump = Bun.spawn(
            ["pg_dump", "--format=custom", "--no-owner", "--no-password", "--file", path],
            {
                env: { PATH: process.env.PATH ?? "", ...pgEnv(databaseUrl, pgDump) },
                stderr: "pipe",
            },
        );
        if ((await dump.exited) !== 0)
            throw new Error(
                `pg_dump failed: ${(await new Response(dump.stderr).text()).trim().slice(0, 500)}`,
            );
        if (key) {
            const iv = randomBytes(IV_BYTES);
            const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
            const out = client.file(name).writer({ type: "application/octet-stream" });
            try {
                await out.write(Buffer.concat([MAGIC, iv]));
                for await (const chunk of Bun.file(path).stream())
                    await out.write(cipher.update(chunk));
                await out.write(Buffer.concat([cipher.final(), cipher.getAuthTag()]));
                await out.end();
            } catch (error) {
                await client.delete(name).catch(() => undefined);
                throw error;
            }
        } else await client.file(name).write(Bun.file(path));
    } finally {
        for (const file of [path, roots])
            await Bun.file(file)
                .delete()
                .catch(() => undefined);
    }
    const names: string[] = [];
    let continuationToken: string | undefined;
    do {
        const page = await client.list({ prefix: PREFIX, continuationToken });
        for (const item of page.contents ?? []) names.push(item.key);
        continuationToken = page.isTruncated ? page.nextContinuationToken : undefined;
    } while (continuationToken);
    const keep = {
        daily: positive(env.BACKUP_KEEP_DAILY, 30),
        monthly: positive(env.BACKUP_KEEP_MONTHLY, 12),
    };
    for (const old of backupsToPrune(names, keep)) await client.delete(old);
    console.info(`[backup] saved ${name}`);
    return name;
}
