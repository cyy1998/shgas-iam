import { expect, test } from "bun:test";
import createApp from "@backend/platform/http/core/create-app";
import { createRouter } from "@backend/platform/http/core/create-router";
import { AuthzUnauthorizedError } from "@backend/platform/runtime/errors";
import pino from "pino";
import { createAdminAppConfig } from "../app.config";

test("Admin protects the RPC root and procedures while leaving readiness public and docs disabled", async () => {
  const health = createRouter();
  health.get("/ready", (c) => c.text("ready"));
  const rpc = createRouter();
  rpc.all("/*", (c) => c.text("procedure"));
  const config = createAdminAppConfig({
    health,
    rpc,
    async authenticate(c, next) {
      if (!c.req.header("Authorization")) throw new AuthzUnauthorizedError("未登录");
      await next();
    },
  });
  const app = createApp(config, { logger: pino({ enabled: false }) });

  expect(await (await app.request("/ready")).text()).toBe("ready");
  for (const path of ["/rpc", "/rpc/", "/rpc/admin.read", "/rpc/doc"]) {
    expect((await app.request(path)).status).toBe(401);
  }
  const response = await app.request("/rpc/admin.read", { headers: { Authorization: "session" } });
  expect(await response.text()).toBe("procedure");
  for (const path of ["/", "/doc", "/rpc-other", "/trpc/admin.read"]) {
    expect((await app.request(path)).status).toBe(404);
  }
});
