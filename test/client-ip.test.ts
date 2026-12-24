import { describe, expect, it } from "bun:test";
import { clientIp } from "../src/client-ip";

const from = (peer: string | undefined, forwarded?: string) =>
    clientIp({
        peer,
        request: new Request("http://localhost/", {
            headers: forwarded === undefined ? {} : { "x-forwarded-for": forwarded },
        }),
    });

describe("the visitor's address", () => {
    it("is the one a proxy on a private address forwards", () => {
        expect(from("127.0.0.1", "8.8.8.8")).toBe("8.8.8.8");
        expect(from("::ffff:172.18.0.1", "2606:4700::1111")).toBe("2606:4700::1111");
        expect(from("172.18.0.1", "192.168.1.20")).toBe("192.168.1.20");
    });

    it("is not one that the visitor made up", () => {
        expect(from("9.9.9.9", "8.8.8.8")).toBe("9.9.9.9");
        expect(from("127.0.0.1", "1.1.1.1, 8.8.8.8")).toBe("8.8.8.8");
        expect(from("127.0.0.1", "8.8.8.8, 192.168.1.20")).toBe("192.168.1.20");
    });

    it("is the connection's own without a usable header", () => {
        expect(from("127.0.0.1")).toBe("127.0.0.1");
        expect(from("127.0.0.1", "unknown, ")).toBe("127.0.0.1");
        expect(from(undefined)).toBeUndefined();
    });
});
