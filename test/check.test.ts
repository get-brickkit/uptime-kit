import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { judge } from "../src/check";
import { fakeProbe, world } from "./helpers";

type Target = Parameters<typeof judge>[0];
const base: Target = {
    type: "http",
    url: "https://site.test/",
    host: "",
    port: 0,
    timeoutMs: 5000,
    acceptedStatus: "200-399",
    method: "GET",
    headers: [],
    body: "",
    ignoreTls: false,
    followRedirects: true,
    invert: false,
    maxResponseMs: 0,
    jsonPath: "",
    jsonOp: "==",
    jsonExpected: "",
    dnsType: "A",
    dnsServer: "",
    intervalSec: 60,
    orgId: "team",
    components: [],
    degradedIsDown: false,
    keyword: "",
    keywordMode: "include",
    certWarnDays: 14,
};
const run = (target: Partial<Target>, w = world()) =>
    Effect.runPromise(judge({ ...base, ...target }).pipe(Effect.provide(fakeProbe(w))));

describe("http", () => {
    it("is up inside the status range and carries the probe's latency", async () => {
        expect(await run({})).toEqual({
            ok: true,
            status: 200,
            latencyMs: 12,
            certDaysLeft: null,
            error: null,
            timing: null,
        });
        const w = world();
        w.status = 399;
        expect((await run({}, w)).ok).toBe(true);
    });
    it("is down outside the range, naming the status", async () => {
        const w = world();
        w.status = 503;
        expect(await run({}, w)).toMatchObject({
            ok: false,
            status: 503,
            error: "status 503 is outside 200-399",
        });
        w.status = 200;
        expect((await run({ acceptedStatus: "201-204" }, w)).ok).toBe(false);
    });
    it("needs a keyword in the body when asked to, and none when told to exclude it", async () => {
        const w = world();
        w.body = "<h1>Welcome back</h1>";
        expect((await run({ keyword: "Welcome" }, w)).ok).toBe(true);
        expect(await run({ keyword: "Goodbye" }, w)).toMatchObject({
            ok: false,
            error: 'keyword "Goodbye" not found',
        });
        expect((await run({ keyword: "Welcome", keywordMode: "exclude" }, w)).error).toBe(
            'keyword "Welcome" found',
        );
        expect((await run({ keyword: "Goodbye", keywordMode: "exclude" }, w)).ok).toBe(true);
    });
    it("turns a failed probe into a down result with its reason and no latency", async () => {
        const w = world();
        w.down.add(base.url);
        expect(await run({}, w)).toEqual({
            ok: false,
            status: null,
            latencyMs: 0,
            certDaysLeft: null,
            error: "connection refused",
        });
    });
});

describe("tcp", () => {
    const tcp: Partial<Target> = { type: "tcp", host: "db.test", port: 5432 };
    it("is up when the port accepts a connection", async () => {
        expect(await run(tcp)).toEqual({
            ok: true,
            status: null,
            latencyMs: 12,
            certDaysLeft: null,
            error: null,
        });
    });
    it("is down when it refuses", async () => {
        const w = world();
        w.down.add("db.test:5432");
        expect(await run(tcp, w)).toMatchObject({ ok: false, error: "connection refused" });
    });
});

describe("cert", () => {
    const cert: Partial<Target> = { type: "cert", url: "https://site.test:8443/ignored" };
    it("is up while enough days are left, and reports them", async () => {
        expect(await run(cert)).toMatchObject({ ok: true, certDaysLeft: 90, error: null });
    });
    it("is down under the warning threshold, and when expired", async () => {
        const w = world();
        w.certDays = 13;
        expect(await run(cert, w)).toMatchObject({
            ok: false,
            certDaysLeft: 13,
            error: "certificate expires in 13 days (warns under 14)",
        });
        w.certDays = 14;
        expect((await run(cert, w)).ok).toBe(true);
        w.certDays = -2;
        expect(await run(cert, w)).toMatchObject({ ok: false, error: "certificate has expired" });
    });
    it("is down when the handshake fails", async () => {
        const w = world();
        w.down.add("site.test");
        expect(await run(cert, w)).toMatchObject({ ok: false, error: "handshake failed" });
    });
});
