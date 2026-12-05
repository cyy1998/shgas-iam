import { defineConfig } from "@backend/platform/http/core/define-config";

export default defineConfig({
  openapi: { enabled: (env) => env.nodeEnv !== "production" },
  tiers: [{ name: "integration", basePath: "/", title: "IAM Integration API" }],
});
