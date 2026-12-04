import type { createEndEmployment } from "@backend/directory/employment/admin-commands";
import {
  type CreateUserDocumentInvalidationDeps,
  createUserDocumentInvalidation,
} from "@backend/documents/core/user/producer";
import type { Database } from "@backend/platform/db";
import { type AfterCommitLoggerPort, createSourceUnitOfWork } from "@backend/platform/unit-of-work";

export function createEndEmploymentDependencies(options: {
  db: Database;
  logger: AfterCommitLoggerPort;
  jobProducer: CreateUserDocumentInvalidationDeps["jobProducer"];
  clock: CreateUserDocumentInvalidationDeps["clock"];
}): Parameters<typeof createEndEmployment>[0] {
  const { db, logger, jobProducer, clock } = options;
  return {
    clock,
    uow: createSourceUnitOfWork(db, logger),
    async recordUserDocumentChange(tx, change, ...relatedChanges) {
      await createUserDocumentInvalidation({
        db: tx.db,
        jobProducer,
        lifecycle: { afterCommit: tx.afterCommit, observability: tx.observability },
        clock,
      }).recordChanges([change, ...relatedChanges]);
    },
  };
}
