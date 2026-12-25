import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

export default defineConfig({
    plugins: [tailwindcss()],
    server: {
        // The page and the API share one origin, so the session cookie needs no CORS.
        // MCP clients look for OAuth metadata at the origin root and talk to /mcp, so those go to the API too.
        proxy: {
            "/api": { target: "http://localhost:4000" },
            "/.well-known": { target: "http://localhost:4000" },
            "/mcp": { target: "http://localhost:4000" },
            "/badge": { target: "http://localhost:4000" },
            "/subscription": { target: "http://localhost:4000" },
            "^/status/[^/]+/rss$": { target: "http://localhost:4000" },
        },
    },
});
