import { afterAll } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { watchDatabase } from "./db";

await watchDatabase();

const gone = (pid: number) => {
    try {
        process.kill(pid, 0);
        return false;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
};

// A temporary folder for each run: runs side by side would otherwise see, and delete, each other's files. Its name
// holds the process, so that a later run can remove what a killed one left.
const shared = tmpdir();
for (const name of readdirSync(shared)) {
    const pid = /^wakebird-test-(\d+)-/.exec(name)?.[1];
    if (!pid || !gone(Number(pid))) continue;
    try {
        rmSync(join(shared, name), { recursive: true, force: true });
    } catch {
        // Another user's, in a shared /tmp: theirs to remove.
    }
}
const own = mkdtempSync(join(shared, `wakebird-test-${process.pid}-`));
process.env.TMPDIR = own;
afterAll(() => rmSync(own, { recursive: true, force: true }));
