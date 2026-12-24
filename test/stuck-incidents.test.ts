import { describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checks, incidents, monitors } from "../src/schema";
import { hasDatabase } from "./db";
import { open } from "./helpers";

const drizzle = join(import.meta.dir, "../drizzle");
const folder = readdirSync(drizzle).find((name) => name.endsWith("_close_stuck_incidents"))!;
const migration = readFileSync(join(drizzle, folder, "migration.sql"), "utf8");

describe.skipIf(!hasDatabase)("incidents that an overlap left open", () => {
    it("end at the recovery, and a real one stays open", async () => {
        const x = await open();
        const a = await x.signUp();
        const monitor = async (state: "up" | "down", failingSince: number | null) => {
            const { id } = await x.addMonitor(a);
            await x.db.update(monitors).set({ state, failingSince }).where(eq(monitors.id, id));
            return id;
        };
        const incident = (id: string, monitorId: string, startedAt: number, resolvedAt?: number) =>
            x.db.insert(incidents).values({
                id,
                orgId: a.orgId,
                monitorId,
                startedAt,
                ...(resolvedAt && { resolvedAt, durationMs: resolvedAt - startedAt }),
            });

        const recovered = await monitor("up", null);
        await incident("twin", recovered, 1000, 5000);
        await incident("left-over", recovered, 1010);
        const checked = await monitor("up", null);
        await incident("no-twin", checked, 1000);
        await x.db.insert(checks).values([
            { monitorId: checked, ok: true, latencyMs: 1, checkedAt: 900 },
            { monitorId: checked, ok: false, latencyMs: 1, checkedAt: 3000 },
            { monitorId: checked, ok: true, latencyMs: 1, checkedAt: 4000 },
        ]);
        const down = await monitor("down", 7000);
        await incident("real", down, 7000);
        await incident("double", down, 7010);

        for (let i = 0; i < 2; i++) {
            await x.db.execute(migration);
            const rows = (await x.rows(incidents)) as (typeof incidents.$inferSelect)[];
            expect(
                Object.fromEntries(rows.map((r) => [r.id, [r.resolvedAt, r.durationMs]])),
            ).toEqual({
                twin: [5000, 4000],
                "left-over": [5000, 3990],
                "no-twin": [4000, 3000],
                real: [null, null],
                double: [7010, 0],
            });
        }
    });
});
