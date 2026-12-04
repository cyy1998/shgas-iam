import type { WorkerEnv } from "@backend/surfaces/worker/env";
import type { WorkerQueueRegistration } from "@backend/surfaces/worker/modules/registry";
import { OK, SERVICE_UNAVAILABLE } from "@iam/contracts-core/http";
import type { Hono } from "hono";
import { Hono as HonoApp } from "hono";
import { basicAuth } from "hono/basic-auth";
import type Redis from "ioredis";
import { createDashboardPlugin } from "./dashboard";

export interface WorkerHealthState {
  enabledModules: string[];
  dashboardOnly: boolean;
  modulesStarted: boolean;
}

export interface WorkerHealthCheckResult {
  ready: boolean;
  dependencies: {
    db: "ok" | "error" | "skipped";
    redis: "ok" | "error" | "skipped";
  };
  error?: string;
}

export interface CreateWorkerHttpAppInput {
  env: WorkerEnv;
  redis?: Pick<Redis, "ping">;
  healthState: WorkerHealthState;
  dashboardQueues: WorkerQueueRegistration[];
  checkHealth?: () => Promise<WorkerHealthCheckResult>;
}

export function createWorkerHttpApp(input: CreateWorkerHttpAppInput): Hono {
  const app = new HonoApp();
  const checkHealth = input.checkHealth ?? (() => checkWorkerHealth(input.redis));

  app.get(input.env.http.healthPath, async (c) => {
    const health = await checkHealth();
    const ready = health.ready && input.healthState.modulesStarted;
    return c.json(
      {
        ok: ready,
        enabledModules: input.healthState.enabledModules,
        dashboardOnly: input.healthState.dashboardOnly,
        dashboardEnabled: input.env.dashboard.enabled,
        modulesStarted: input.healthState.modulesStarted,
        dependencies: health.dependencies,
        error: health.error,
      },
      ready ? OK : SERVICE_UNAVAILABLE,
    );
  });

  if (input.env.dashboard.enabled) {
    if (input.env.dashboard.authEnabled) {
      app.use(
        `${input.env.dashboard.path}/*`,
        basicAuth({
          username: input.env.dashboard.username ?? "",
          password: input.env.dashboard.password ?? "",
        }),
      );
      app.use(
        input.env.dashboard.path,
        basicAuth({
          username: input.env.dashboard.username ?? "",
          password: input.env.dashboard.password ?? "",
        }),
      );
    }
    app.route(
      input.env.dashboard.path,
      createDashboardPlugin({
        env: input.env,
        queues: input.dashboardQueues,
      }),
    );
  }

  return app;
}

export function startWorkerHttpServer(app: Hono, port: number, hostname?: string): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    hostname,
    port,
    fetch: app.fetch,
  });
}

async function checkWorkerHealth(redis?: Pick<Redis, "ping">): Promise<WorkerHealthCheckResult> {
  try {
    if (redis !== undefined) {
      await redis.ping();
    }
    return {
      ready: true,
      dependencies: {
        db: "skipped",
        redis: redis === undefined ? "skipped" : "ok",
      },
    };
  } catch (error) {
    return {
      ready: false,
      dependencies: {
        db: "skipped",
        redis: "error",
      },
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
