import { defineConfig } from "@backend/platform/http/core/define-config";

export default defineConfig({
  prefix: "",
  version: "1.0.0",
  openapi: { enabled: false },
  tiers: [
    { name: "health", basePath: "/", title: "Admin API probes" },
    { name: "rpc", title: "管理端RPC API", routeDir: "trpc" },
  ],
});
