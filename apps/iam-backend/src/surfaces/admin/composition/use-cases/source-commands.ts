import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import {
  type CreateUserDocumentInvalidationDeps,
  createUserDocumentInvalidation,
} from "@backend/documents/core/user/producer";
import type { Database } from "@backend/platform/db";
import { type AfterCommitLoggerPort, createSourceUnitOfWork } from "@backend/platform/unit-of-work";

export function createAdminSourceCommandDependencies(options: {
  db: Database;
  logger: AfterCommitLoggerPort;
  jobProducer: CreateUserDocumentInvalidationDeps["jobProducer"];
  clock: CreateUserDocumentInvalidationDeps["clock"];
}): AdminSourceCommandDeps {
  const { db, logger, jobProducer, clock } = options;
  return {
    clock,
    uow: createSourceUnitOfWork(db, logger),
    async recordUserDocumentChanges(tx, changes) {
      await createUserDocumentInvalidation({
        db: tx.db,
        jobProducer,
        lifecycle: { afterCommit: tx.afterCommit, observability: tx.observability },
        clock,
      }).recordChanges(changes);
    },
  };
}
