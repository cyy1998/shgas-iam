import {
  createOrganizationDocumentCommandComposition,
  createUserDocumentCommandComposition,
} from "@backend/documents/jobs/documents/command";
import { createLogger, LoggerSourceApp } from "@backend/platform/runtime/logger";
import {
  MaintenanceCommandCleanupError,
  runMaintenanceCommandWithLifecycle,
} from "@backend/platform/runtime/maintenance";
import type { DocumentRepairInvocation } from "@backend/surfaces/worker/env";
import { DOCUMENT_REPAIR_CLEANUP_FAILURE_EXIT_CODE } from "@backend/surfaces/worker/maintenance/document-repair-protocol";

export async function executeDocumentRepairInvocation(input: DocumentRepairInvocation) {
  const logger = createLogger({
    nodeEnv: input.env.nodeEnv,
    logLevel: input.env.log.level,
    logFormat: input.env.log.format,
    sourceApp: LoggerSourceApp.Worker,
  });
  try {
    if (input.document === "user") {
      let composition: ReturnType<typeof createUserDocumentCommandComposition> | undefined;
      const report = await runMaintenanceCommandWithLifecycle({
        signals: process,
        deadlineMs: input.deadlineMs,
        async shutdown(reason) {
          await composition?.shutdown(reason);
        },
        async run(signal) {
          composition = createUserDocumentCommandComposition({
            env: input.env,
            logger,
            deadlineMs: input.deadlineMs,
            limit: input.limit,
            postgresInvocationId: input.postgresInvocationId,
            signal,
          });
          await composition.connect();
          return await composition.repair({ limit: input.limit, signal });
        },
      });
      if (report.subjectAccess.failed || report.transitionRecovery.failed) process.exitCode = 1;
    } else {
      const composition = createOrganizationDocumentCommandComposition({
        env: input.env,
        logger,
        deadlineMs: input.deadlineMs,
        postgresInvocationId: input.postgresInvocationId,
      });
      const report = await runMaintenanceCommandWithLifecycle({
        signals: process,
        deadlineMs: input.deadlineMs,
        shutdown: composition.shutdown,
        run: async (signal) =>
          await composition.processor.repairFailedOrStale({
            limit: input.limit,
            staleBefore: new Date(Date.now() - input.env.organizationDocument.repairStaleSeconds * 1000),
            signal,
          }),
      });
      logger.info(
        { ...report, publication: "not-verified" },
        "Organization document repair wakeups finished; wait for publication and run verification",
      );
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
