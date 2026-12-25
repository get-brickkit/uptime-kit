import { it } from "bun:test";

it("is too slow", () => Bun.sleep(2_000), 50);
