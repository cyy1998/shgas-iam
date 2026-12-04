import { EnvConfigurationError } from "@backend/platform/runtime/env-schema";
import { parseDocumentRepairInvocation, parseWorkerEnv } from "@backend/surfaces/worker/env";

async function main(entryPath: string) {
  const env = parseWorkerEnv();
  const { logger } = await import("@backend/surfaces/worker/lib/logger");
  const { createWorkerComposition } = await import("@backend/surfaces/worker/composition");
  const composition = await createWorkerComposition({ env, logger, entryPath });

  process.once("SIGINT", () => void composition.shutdown("SIGINT"));
  process.once("SIGTERM", () => void composition.shutdown("SIGTERM"));

  logger.info(
    {
      enabledModules: composition.enabledModules.map((module) => module.key),
      dashboardEnabled: env.dashboard.enabled,
      httpEnabled: env.http.enabled,
      port: env.http.enabled ? env.http.port : undefined,
    },
    "worker started",
  );
}

export async function runWorker(entryPath: string) {
  if (process.argv[2] === "--internal-document-repair") {
    try {
      if (process.argv.length !== 3) throw new Error("Unexpected private repair arguments");
      const input = parseDocumentRepairInvocation();
      const { executeDocumentRepairInvocation } = await import("@backend/surfaces/worker/maintenance/document-repair");
      await executeDocumentRepairInvocation(input);
    } catch (error) {
      process.exitCode = 1;
      process.stderr.write(
        error instanceof EnvConfigurationError ? `${error.message}\n` : "Invalid private Worker repair invocation.\n",
      );
    }
  } else {
    void main(entryPath);
  }
}
