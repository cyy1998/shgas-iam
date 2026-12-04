import {
  type CreateUserDocumentInvalidationDeps,
  createUserDocumentInvalidation,
} from "@backend/documents/core/user/producer";
import type { DbClient } from "@backend/platform/db";
import { createAuditLogWriter } from "@backend/platform/db/audit";
import { createSubjectAccessTransitionRepository } from "@backend/platform/db/subject-access-transition";
import type { AfterCommitLoggerPort, SourcePorts } from "@backend/platform/unit-of-work";
import { createUnitOfWork } from "@backend/platform/unit-of-work";
import { createAuthApiRepositories } from "../repositories";
import type { ClockPort } from "../runtime/types";

export function createAuthApiUnitOfWork(options: {
  db: DbClient;
  logger: AfterCommitLoggerPort;
  userDocumentJobProducer: CreateUserDocumentInvalidationDeps["jobProducer"];
  clock: Pick<ClockPort, "nowDate">;
}) {
  return createUnitOfWork({
    db: options.db,
    logger: options.logger,
    createTxPorts: (tx, lifecycle) => {
      const repositories = createAuthApiRepositories(tx);
      const source: SourcePorts = { db: tx, observability: lifecycle.observability };
      return {
        ...source,
        repositories,
        auditLogWriter: createAuditLogWriter({ sourceApp: "auth-api", auditRepository: repositories.audit }),
        subjectAccessMutation: createSubjectAccessTransitionRepository(tx),
        userDocumentInvalidation: createUserDocumentInvalidation({
          db: tx,
          jobProducer: options.userDocumentJobProducer,
          lifecycle,
          clock: options.clock,
        }),
      };
    },
  });
}
