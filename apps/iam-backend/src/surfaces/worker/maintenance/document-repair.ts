import {
  executeOrganizationDocumentRepair,
  executeUserDocumentRepair,
} from "@backend/documents/jobs/documents/command";
import { createLogger, LoggerSourceApp } from "@backend/platform/runtime/logger";
import { MaintenanceCommandCleanupError } from "@backend/platform/runtime/maintenance";
import type { DocumentRepairInvocation } from "@backend/surfaces/worker/env";
import { DOCUMENT_REPAIR_CLEANUP_FAILURE_EXIT_CODE } from "@backend/surfaces/worker/maintenance/document-repair-protocol";

export async function executeDocumentRepairInvocation(input: DocumentRepairInvocation) {
  const logger = createLogger({
    nodeEnv: input.env.nodeEnv,
    logLevel: input.env.log.level,
    logFormat: input.env.log.format,
    extraRedactPaths: input.env.log.extraRedactPaths,
    sourceApp: LoggerSourceApp.Worker,
  });
  try {
    if (input.document === "user") {
      await executeUserDocumentRepair({
        env: input.env,
        defaultJobOptions: input.jobOptions,
        logger,
        signals: process,
        deadlineMs: input.deadlineMs,
        limit: input.limit,
        postgresInvocationId: input.postgresInvocationId,
        repairOptions: { limit: input.limit },
      });
    } else {
      const report = await executeOrganizationDocumentRepair({
        env: input.env,
        defaultJobOptions: input.jobOptions,
        logger,
        signals: process,
        deadlineMs: input.deadlineMs,
        postgresInvocationId: input.postgresInvocationId,
        limit: input.limit,
        cutoff: { repairStaleSeconds: input.env.organizationDocument.repairStaleSeconds },
      });
      if (report.failed) process.exitCode = 1;
    }
  } catch (error) {
    process.exitCode =
      error instanceof MaintenanceCommandCleanupError
        ? DOCUMENT_REPAIR_CLEANUP_FAILURE_EXIT_CODE
        : process.exitCode || 1;
    logger.error(
      { event: "document.repair.child.failed", cleanupFailed: error instanceof MaintenanceCommandCleanupError },
      "Document repair failed; durable work remains for retry",
    );
  }
}
