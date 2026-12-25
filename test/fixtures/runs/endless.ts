import { it } from "bun:test";

const server = Bun.spawn(["sleep", "50"]);
console.error(`started ${server.pid} and never done`);
it("never ends", () => new Promise(() => {}), 60_000);
