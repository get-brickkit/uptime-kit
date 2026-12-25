import { expect, it } from "bun:test";

Promise.reject(new Error("broken outside any test"));

it("is fine", () => {});
it("is broken too", () => expect(1).toBe(2));
