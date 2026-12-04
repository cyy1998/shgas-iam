import { createApplicationAdmissionEvaluator } from "@backend/documents/core/user/admission";
import type { DbClient } from "@backend/platform/db";
import type { AfterCommitLoggerPort } from "@backend/platform/unit-of-work";
import { createUnitOfWork } from "@backend/platform/unit-of-work";
import { createAuditRepository } from "@backend/surfaces/admin/services/audit/audit.repository";
import { createAdminAuditService } from "@backend/surfaces/admin/services/audit/audit.service";
import type { AdminClientRuntimeInvalidationPort } from "@backend/surfaces/admin/services/client/client.port";
import { createClientAdmissionRepository } from "@backend/surfaces/admin/services/client-admission/client-admission.repository";
import { createClientAdmissionService } from "@backend/surfaces/admin/services/client-admission/client-admission.service";

export function createClientAdmissionManagement(options: {
  db: DbClient;
  adminClientCodes: readonly string[];
  invalidation: AdminClientRuntimeInvalidationPort;
  logger: AfterCommitLoggerPort;
}) {
  const repository = createClientAdmissionRepository(options.db);
  return createClientAdmissionService({
    ...options,
    client: repository,
    users: repository,
    evaluator: createApplicationAdmissionEvaluator(options.db),
    uow: createUnitOfWork({
      db: options.db,
      logger: options.logger,
      createTxPorts: (tx) => ({
        client: createClientAdmissionRepository(tx),
        audit: createAdminAuditService({ auditRepository: createAuditRepository(tx) }),
      }),
    }),
  });
}
