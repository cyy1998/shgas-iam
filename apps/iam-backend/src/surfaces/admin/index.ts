import process from "node:process";
import app, { adminApiLogger, closeAdminApi } from "./app";
import env from "./runtime-env";

export async function startAdminApi() {
  const server = await bind();
  const stopped = new Promise<void>((resolve) => {
    process.once("SIGINT", () => resolve());
    process.once("SIGTERM", () => resolve());
  });
  adminApiLogger.info(
    { event: "admin.api.started", port: server.port },
    `server: http://${env.hostname ?? "localhost"}:${server.port}`,
  );
  await stopped;

  const drainDeadline = setTimeout(() => void server.stop(true), 5_000);
  try {
    await server.stop(false);
  } finally {
    clearTimeout(drainDeadline);
    await closeAdminApi();
  }
  process.exit(0);

  async function bind() {
    try {
      return Bun.serve({ hostname: env.hostname, port: env.port, fetch: app.fetch });
    } catch (error) {
      try {
        await closeAdminApi();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Admin API listen and cleanup failed");
      }
      throw error;
    }
  }
}
