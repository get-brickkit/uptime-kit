import { expect, it } from "bun:test";

// Put together here, so that a source line in Bun's report of the failure is not taken for the output.
const refusal = ["ERROR", "refused"].join(": ");

it("is fine", () => console.error(refusal));
// More than 20, after which Bun lists the failed tests twice.
it.each(Array.from({ length: 25 }, (_, i) => i))("is fine, number %i", () => {});
it("is broken", () => {
    console.log("what the broken test printed");
    expect("got").toBe("wanted");
});
it("is fine too", () => console.error(refusal));
