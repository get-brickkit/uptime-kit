export default {
    dbCredentials: {
        url: process.env.DATABASE_URL ?? "postgresql://localhost:5432/uptime_kit",
    },
    dialect: "postgresql",
    out: "./drizzle",
    schema: "./src/db-schema.ts",
};
