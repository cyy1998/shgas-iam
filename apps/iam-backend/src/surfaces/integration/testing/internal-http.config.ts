import { defineConfig } from "@backend/platform/http/core/define-config";

export default defineConfig({
  prefix: "",
  tiers: [{ name: "internal", title: "内部API" }],
});
