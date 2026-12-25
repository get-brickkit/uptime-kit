import { expect, it } from "bun:test";

// A plain ping and not the probe, so that a broken probe cannot skip its own test. macOS drops the echo in stealth mode.
const noPing =
    Bun.which("ping") === null
        ? "this machine has no ping command"
        : Bun.spawnSync(["ping", "-c", "1", "-n", "127.0.0.1"], { timeout: 2000 }).success
          ? ""
          : "127.0.0.1 does not answer ping";

/** A test that pings 127.0.0.1: skipped with the reason where nothing answers, but never in CI, where it must run. */
export function itNeedsPing(name: string, test: () => Promise<void>): void {
    const skip = noPing !== "" && !process.env.CI;
    it.skipIf(skip)(skip ? `${name} (skipped: ${noPing})` : name, async () => {
        expect(noPing).toBe("");
        await test();
    });
}
