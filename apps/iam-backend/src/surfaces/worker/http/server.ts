import { OK, SERVICE_UNAVAILABLE } from "@iam/contracts-core/http";
import { Hono } from "hono";

interface CreateWorkerHttpAppInput {
  healthPath: string;
  enabledModules: string[];
  checkDatabase: () => Promise<void>;
  checkRedis: () => Promise<string>;
}

export function createWorkerHttpApp(input: CreateWorkerHttpAppInput) {
  const app = new Hono();
  app.get(input.healthPath, async (c) => {
    const [db, redis] = await Promise.allSettled([input.checkDatabase(), input.checkRedis()]);
    const ready = db.status === "fulfilled" && redis.status === "fulfilled";
    return c.json(
      {
        ok: ready,
        enabledModules: input.enabledModules,
        modulesStarted: true,
        dependencies: {
          db: db.status === "fulfilled" ? "ok" : "error",
          redis: redis.status === "fulfilled" ? "ok" : "error",
        },
      },
      ready ? OK : SERVICE_UNAVAILABLE,
    );
  });
  return app;
}

export function startWorkerHttpServer(app: Hono, port: number, hostname?: string): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    hostname,
    port,
    fetch: app.fetch,
  });
}
