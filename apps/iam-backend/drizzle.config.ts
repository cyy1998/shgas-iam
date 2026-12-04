import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { defineConfig } from "drizzle-kit";

if (existsSync("env/db/.env")) loadEnvFile("env/db/.env");

const databaseUrl = process.env.DATABASE_URL;
export default defineConfig({
  schema: "./src/platform/db/schema/index.ts",
  out: "./src/platform/db/migrations",
  dialect: "postgresql",
  dbCredentials: {
    url: databaseUrl ?? "",
  },
});
