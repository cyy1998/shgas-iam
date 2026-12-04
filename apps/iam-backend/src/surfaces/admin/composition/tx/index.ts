import type { DbClient } from "@backend/platform/db";
import { type AfterCommitLoggerPort, createUnitOfWork } from "@backend/platform/unit-of-work";
import { createAuditRepository } from "@backend/surfaces/admin/services/audit/audit.repository";
import { createAdminAuditService } from "@backend/surfaces/admin/services/audit/audit.service";
import { createClientRepository } from "@backend/surfaces/admin/services/client/client.repository";

export function createAdminApiUnitOfWork(options: { db: DbClient; logger: AfterCommitLoggerPort }) {
  return createUnitOfWork({
    db: options.db,
    logger: options.logger,
    createTxPorts: (tx) => ({
      repositories: { client: createClientRepository(tx) },
      auditService: createAdminAuditService({ auditRepository: createAuditRepository(tx) }),
    }),
  });
}
