import { afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireDatabase } from "./db";

await requireDatabase({ starting: true });
// Queries to a server that stops answering wait for good, so ask it again while the tests run.
setInterval(requireDatabase, 2_000).unref();

// A temporary folder for each run: runs side by side would otherwise see, and delete, each other's files.
const own = mkdtempSync(join(tmpdir(), "wakebird-test-"));
process.env.TMPDIR = own;
afterAll(() => rmSync(own, { recursive: true, force: true }));
