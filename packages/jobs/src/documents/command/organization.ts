import { createMaintenancePostgresResources } from "@iam/db/maintenance";
import { createOrganizationDocumentProcessor } from "@iam/documents/organization/maintenance";
import type { createLogger } from "@iam/runtime/logger";
import { closeMaintenanceResources } from "@iam/runtime/maintenance";
import type { RedisConfig } from "@iam/runtime/redis/config";
import { createOrganizationDocumentWriteResources } from "../organization/write-resources";

export function createOrganizationDocumentCommandComposition(options: {
  env: { databaseUrl: string; redis: RedisConfig };
  logger: Pick<ReturnType<typeof createLogger>, "info" | "error">;
  deadlineMs: number;
  postgresInvocationId?: string;
}) {
  const postgres = createMaintenancePostgresResources({
    databaseUrl: options.env.databaseUrl,
    deadlineMs: options.deadlineMs,
    invocationId: options.postgresInvocationId,
  });
  const resources = createOrganizationDocumentWriteResources({
    redis: options.env.redis,
    logger: options.logger,
  });
  const processor = createOrganizationDocumentProcessor({ db: postgres.db, jobProducer: resources.jobProducer });
  let closing: Promise<void> | undefined;
  return {
    processor,
    shutdown(signal: string) {
      options.logger.info(
        { signal, applicationName: postgres.applicationName },
        "Organization document command shutting down",
      );
      closing ??= closeMaintenanceResources([resources.close(), postgres.close(signal)]);
      return closing;
    },
  };
}
