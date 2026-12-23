import { expect, test } from "bun:test";
import { createWorkerHttpApp } from "@backend/surfaces/worker/http/server";

function workerApp(failure?: "db" | "redis") {
  return createWorkerHttpApp({
    healthPath: "/status",
    enabledModules: ["user-document"],
    async checkDatabase() {
      if (failure === "db") throw new Error("private database error");
    },
    async checkRedis() {
      if (failure === "redis") throw new Error("private Redis error");
      return "PONG";
    },
  });
}

test("serves readiness only at the configured health path", async () => {
  const app = workerApp();
  const response = await app.request("/status");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    ok: true,
    enabledModules: ["user-document"],
    modulesStarted: true,
    dependencies: { db: "ok", redis: "ok" },
  });
  expect((await app.request("/healthz")).status).toBe(404);
  expect((await app.request("/admin/queues")).status).toBe(404);
});

test.each(["db", "redis"] as const)("reports a %s outage without exposing connection details", async (failure) => {
  const response = await workerApp(failure).request("/status");
  expect(response.status).toBe(503);
  const body = await response.json();
  expect(body).toMatchObject({
    ok: false,
    dependencies: { db: failure === "db" ? "error" : "ok", redis: failure === "redis" ? "error" : "ok" },
  });
  expect(JSON.stringify(body)).not.toContain("private");
});
