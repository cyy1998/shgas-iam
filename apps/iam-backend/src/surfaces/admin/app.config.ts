import { defineConfig } from "@backend/platform/http/core/define-config";

export default defineConfig({
  prefix: "",
  openapi: { enabled: false },
  tiers: [
    { name: "health", basePath: "/", title: "Admin API probes" },
    { name: "rpc", title: "管理端RPC API", routeDir: "trpc" },
  ],
});
