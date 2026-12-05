import { defineConfig } from "@backend/platform/http/core/define-config";

export default defineConfig({
  prefix: "",
  openapi: { enabled: (env) => env.nodeEnv !== "production" },
  tiers: [
    { name: "health", basePath: "/", title: "Health" },
    { name: "sso", title: "Custom SSO" },
    { name: "oidc", title: "OpenID Connect" },
  ],
});
