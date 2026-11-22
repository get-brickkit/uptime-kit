// Turns an encrypted backup back into a pg_dump file for pg_restore:
//   BACKUP_ENCRYPTION_KEY=... bun scripts/decrypt-backup.ts <name>.dump.enc <name>.dump
import { decryptBackup, parseBackupKey } from "../src/backup";

const [input, output] = process.argv.slice(2);
const key = process.env.BACKUP_ENCRYPTION_KEY;
if (!input || !output || !key) {
    console.error(
        "BACKUP_ENCRYPTION_KEY=... bun scripts/decrypt-backup.ts <in>.dump.enc <out>.dump",
    );
    process.exit(1);
}
await Bun.write(output, decryptBackup(parseBackupKey(key), await Bun.file(input).bytes()));
console.info(
    `Wrote ${output}. Restore with: pg_restore --no-owner --clean --if-exists --dbname "$DATABASE_URL" ${output}`,
);
