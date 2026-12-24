import { describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { Probe, ProbeFailed } from "../src/probe";
import { incidents, monitors } from "../src/schema";
import { hasDatabase } from "./db";
import { crudOf, fakeProbe, open, world } from "./helpers";

/** A probe whose answers the test hands out, so two checks of one monitor can overlap. */
const heldProbe = () => {
    const waiting: ((ok: boolean) => void)[] = [];
    const http = () =>
        Effect.promise(() => new Promise<boolean>((resolve) => waiting.push(resolve))).pipe(
            Effect.flatMap((ok) =>
                ok
                    ? Effect.succeed({ status: 200, body: "", latencyMs: 5 })
                    : Effect.fail(new ProbeFailed({ reason: "connection refused" })),
            ),
        );
    const layer = Layer.effect(
        Probe,
        Effect.map(Effect.provide(Probe, fakeProbe(world())), (probe) => ({ ...probe, http })),
    );
    const started = async (n: number) => {
        while (waiting.length < n) await Bun.sleep(2);
    };
    return { waiting, layer, started };
};

describe.skipIf(!hasDatabase)("two checks of one monitor that overlap", () => {
    const overlap = async () => {
        const probe = heldProbe();
        const x = await open({ probe: probe.layer });
        const a = await x.signUp();
        const m = await x.addMonitor(a, { retries: 0 });
        const slack = await a.call("/api/uptime/channel", {
            name: "s",
            kind: "slack",
            config: { url: "https://hooks.test/s" },
        });
        await crudOf(a, "monitor").update(m.id, { channelIds: [slack.id] });
        const sweep = x.checkDue();
        await probe.started(1);
        await Bun.sleep(5);
        const manual = a.call("/api/uptime/check", { id: m.id });
        await probe.started(2);
        return { x, a, m, probe, sweep, manual };
    };

    it("opens one incident and sends one alert for one outage, and closes it on recovery", async () => {
        const { x, a, m, probe, sweep, manual } = await overlap();
        probe.waiting[0]!(false);
        await sweep;
        probe.waiting[1]!(false);
        await manual;
        await x.settle();
        const back = a.call("/api/uptime/check", { id: m.id });
        await probe.started(3);
        probe.waiting[2]!(true);
        await back;
        await x.settle();
        const rows = (await x.rows(incidents)) as any[];
        const [row] = (await x.rows(monitors)) as any[];
        expect({
            state: row.state,
            incidents: rows.length,
            stillOpen: rows.filter((r) => r.resolvedAt === null).length,
            alerts: x.notifier.sent.map((s) => s.notice.event),
        }).toEqual({
            state: "up",
            incidents: 1,
            stillOpen: 0,
            alerts: ["monitor.down", "monitor.up"],
        });
    });

    it("keeps the newer result when an older check answers last", async () => {
        const { x, probe, sweep, manual } = await overlap();
        probe.waiting[1]!(false);
        await manual;
        probe.waiting[0]!(true);
        await sweep;
        await x.settle();
        expect(((await x.rows(monitors)) as any[])[0].state).toBe("down");
        expect(await x.rows(incidents)).toMatchObject([{ resolvedAt: null }]);
        expect(x.notifier.sent.map((s) => s.notice.event)).toEqual(["monitor.down"]);
    });
});
