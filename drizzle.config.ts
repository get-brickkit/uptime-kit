// Only Drizzle Kit reads this. It reads process.env directly and imports nothing
// from the app: Kit loads this file with require(), and @brickkit/core is ESM-only.
export default {
    dbCredentials: {
        url: process.env.DATABASE_URL ?? "postgresql://localhost:5432/uptime_kit",
    },
    dialect: "postgresql",
    out: "./drizzle",
    schema: "./src/db-schema.ts",
};
