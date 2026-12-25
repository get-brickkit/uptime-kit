import { defineConfig } from "@brickkit/cli/config";
import { leaveOut } from "./scripts/leave-out";

export default defineConfig({
    entry: "src/app.ts",
    // The server formats dates in en-US only. Other languages would add 5 MB to the download, and Bun exits on one that is left out.
    build: { compile: true, trim: { locales: ["en"] }, plugins: [leaveOut] },
    // The single-app-entry rule reads test/helpers.ts, which builds an app per test from the same service.
    lint: { presets: ["recommended", "layout"], ignore: ["test/**"] },
});
