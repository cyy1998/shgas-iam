import {
  createOrganizationDocumentProcessor,
  type OrganizationDocumentRepairOptions,
  type OrganizationDocumentRepairReport,
} from "@backend/documents/core/organization/maintenance";
import { createMaintenancePostgresResources } from "@backend/platform/db/maintenance";
import type { createLogger } from "@backend/platform/runtime/logger";
import { closeMaintenanceResources, runMaintenanceCommandWithLifecycle } from "@backend/platform/runtime/maintenance";
import type { RedisConfig } from "@backend/platform/runtime/redis/config";
import type { CreateJobQueueInput } from "../../queue";
import { createOrganizationDocumentWriteResources } from "../organization/write-resources";

type RepairLogger = { info: (data: Record<string, unknown>, message: string) => void };

interface OrganizationDocumentCommandOptions {
  env: { databaseUrl: string; redis: RedisConfig };
  logger: Pick<ReturnType<typeof createLogger>, "info" | "error">;
  defaultJobOptions?: CreateJobQueueInput["defaultJobOptions"];
  deadlineMs: number;
  postgresInvocationId?: string;
}

export function createOrganizationDocumentCommandComposition(options: OrganizationDocumentCommandOptions) {
  const postgres = createMaintenancePostgresResources({
    databaseUrl: options.env.databaseUrl,
    deadlineMs: options.deadlineMs,
    invocationId: options.postgresInvocationId,
  });
  const resources = createOrganizationDocumentWriteResources({
    redis: options.env.redis,
    defaultJobOptions: options.defaultJobOptions,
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

export async function runOrganizationDocumentRepairCommand(
  deps: {
    processor: {
      repairFailedOrStale: (options: OrganizationDocumentRepairOptions) => Promise<OrganizationDocumentRepairReport>;
    };
    logger: RepairLogger;
  },
  options: OrganizationDocumentRepairOptions,
) {
  const work = await deps.processor.repairFailedOrStale(options);
  options.signal?.throwIfAborted();
  return reportRepairWakeups(deps.logger, { ...work, status: work.failed ? "failed" : "enqueued" });
}

function reportRepairWakeups<T extends OrganizationDocumentRepairReport>(logger: RepairLogger, work: T) {
  const report = { ...work, publication: "not-verified" };
  logger.info(report, "Organization document repair wakeups finished; wait for publication and run verification");
  return report;
}

export async function executeOrganizationDocumentRepair(
  options: OrganizationDocumentCommandOptions & {
    signals: Parameters<typeof runMaintenanceCommandWithLifecycle>[0]["signals"];
    limit: number;
    cutoff: { staleBefore: Date } | { repairStaleSeconds: number };
  },
) {
  const { signals, deadlineMs, cutoff, limit, logger } = options;
  const composition = createOrganizationDocumentCommandComposition(options);
  const manual = "staleBefore" in cutoff;
  const work = await runMaintenanceCommandWithLifecycle({
    signals,
    deadlineMs,
    shutdown: composition.shutdown,
    async run(signal) {
      if (manual) {
        return await runOrganizationDocumentRepairCommand(
          { processor: composition.processor, logger },
          { limit, signal, staleBefore: cutoff.staleBefore },
        );
      }
      return await composition.processor.repairFailedOrStale({
        limit,
        signal,
        staleBefore: new Date(Date.now() - cutoff.repairStaleSeconds * 1000),
      });
    },
  });
  if (!manual) reportRepairWakeups(logger, work);
  return work;
}
