import tailwindcss from "@tailwindcss/vite";
import { defineConfig, type Plugin } from "vite";

// Cloudflare sets WORKERS_CI when it builds uptime.brickkit.dev. That site counts page views with our own Umami.
// A self-hosted copy is built without it and has no analytics at all.
const analytics: Plugin = {
    name: "site-analytics",
    transformIndexHtml: () =>
        process.env.WORKERS_CI
            ? [
                  {
                      tag: "script",
                      injectTo: "head",
                      attrs: {
                          defer: true,
                          src: "https://unami.rega.run/script.js",
                          "data-website-id": "30f88df2-2ac0-4d47-b039-a25f2faa5f93",
                          "data-domains": "uptime.brickkit.dev",
                          "data-exclude-hash": "true",
                          "data-exclude-search": "true",
                      },
                  },
              ]
            : [],
};

export default defineConfig({
    plugins: [tailwindcss(), analytics],
    server: {
        // The page and the API share one origin, so the session cookie needs no CORS.
        // MCP clients look for OAuth metadata at the origin root and talk to /mcp, so those go to the API too.
        proxy: {
            "/api": { target: "http://localhost:4000" },
            "/.well-known": { target: "http://localhost:4000" },
            "/mcp": { target: "http://localhost:4000" },
            "/badge": { target: "http://localhost:4000" },
            "^/status/[^/]+/rss$": { target: "http://localhost:4000" },
        },
    },
});
