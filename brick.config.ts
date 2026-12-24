import { defineConfig } from "@brickkit/cli/config";

export default defineConfig({
    entry: "src/app.ts",
    // The server formats dates in en-US only. Other languages' data would add 5 MB to the image.
    build: { compile: true, trim: { locales: ["en"] } },
});
