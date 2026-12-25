import { it } from "bun:test";

console.error("started and never done");
it("never ends", () => new Promise(() => {}), 60_000);
