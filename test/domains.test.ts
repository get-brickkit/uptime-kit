import { describe, expect, it } from "bun:test";
import { hasToken, txtName, normalizeDomain } from "../src/domains";
import { hasDatabase } from "./db";
import { expectStatus, open } from "./helpers";

describe("domain names", () => {
    it("takes a public host name, lower-cased, and refuses the rest", () => {
        expect(normalizeDomain(" Status.Acme.com. ", "app.test")).toBe("status.acme.com");
        expect(normalizeDomain("acme", "app.test")).toBeNull();
        expect(normalizeDomain("10.0.0.1", "app.test")).toBeNull();
        expect(normalizeDomain("https://acme.com", "app.test")).toBeNull();
        expect(normalizeDomain("app.test", "app.test")).toBeNull();
        expect(normalizeDomain("evil.app.test", "app.test")).toBeNull();
    });

    it("finds the token in a TXT record, even one split in chunks", () => {
        expect(hasToken([["other"], ["wakebird-", "verify=abc"]], "wakebird-verify=abc")).toBe(
            true,
        );
        expect(hasToken([["wakebird-verify=abd"]], "wakebird-verify=abc")).toBe(false);
    });

    it("keeps the record name a token was made for", () => {
        expect(txtName("a.com", "wakebird-verify=1")).toBe("_wakebird.a.com");
        expect(txtName("a.com", "uptime-kit-verify=1")).toBe("_uptime-kit.a.com");
    });
});

describe.skipIf(!hasDatabase)("custom domains", () => {
    it("serves a page on its domain only once the TXT record proves it, and only for one page", async () => {
        const records = new Map<string, string[][]>();
        const x = await open({ txt: async (name) => records.get(name) ?? [] });
        const a = await x.signUp();
        const b = await x.signUp();
        const page = await a.call("/api/uptime/status-page", {
            slug: "acme",
            title: "A",
            groups: [],
        });
        const other = await b.call("/api/uptime/status-page", {
            slug: "other",
            title: "B",
            groups: [],
        });
        const host = async (h: string) =>
            (await (await x.send(`/api/uptime/instance?host=${h}`, "GET")).json()).domainSlug;
        const allowed = async (d: string) =>
            (await x.send(`/_domains/allowed?domain=${d}`, "GET")).status;

        await expectStatus(
            await a.raw("/api/uptime/set-page-domain", { id: page.id, domain: "localhost" }),
            400,
        );
        await expectStatus(
            await b.raw("/api/uptime/set-page-domain", { id: page.id, domain: "status.acme.com" }),
            404,
        );
        const set = await a.call("/api/uptime/set-page-domain", {
            id: page.id,
            domain: "Status.Acme.com",
        });
        expect(set.domain).toBe("status.acme.com");

        expect((await a.call("/api/uptime/verify-page-domain", { id: page.id })).verified).toBe(
            false,
        );
        expect(await host("status.acme.com")).toBeNull();
        expect(await allowed("status.acme.com")).toBe(404);

        records.set("_wakebird.status.acme.com", [[set.token]]);
        expect(await a.call("/api/uptime/verify-page-domain", { id: page.id })).toEqual({
            verified: true,
            error: null,
        });
        expect(await host("status.acme.com:443")).toBe("acme");
        expect(await allowed("status.acme.com")).toBe(200);

        await expectStatus(
            await b.raw("/api/uptime/set-page-domain", { id: other.id, domain: "status.acme.com" }),
            409,
        );

        await a.call("/api/uptime/set-page-domain", { id: page.id, domain: "" });
        expect(await host("status.acme.com")).toBeNull();
    });
});
