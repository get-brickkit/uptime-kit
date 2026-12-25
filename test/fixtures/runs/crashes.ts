import { it } from "bun:test";

it("ends the process", () => {
    console.error("the last words");
    process.exit(0);
});
