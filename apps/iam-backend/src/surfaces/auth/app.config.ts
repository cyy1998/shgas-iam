import { defineConfig } from "@backend/platform/http/core/define-config";

export default defineConfig({
  prefix: "",
  openapi: { enabled: (env) => env.nodeEnv !== "production" },
  tiers: [
    { name: "health", basePath: "/", title: "Auth API probes" },
    { name: "auth", title: "身份认证与账号自助" },
    { name: "sso", title: "第三方登录回调" },
  ],
});
