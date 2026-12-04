import { randomBytes, randomUUID } from "node:crypto";
import type { DbClient } from "@backend/platform/db";
import type { AfterCommitLoggerPort } from "@backend/platform/unit-of-work";
import { createUnitOfWork } from "@backend/platform/unit-of-work";
import { createClientSsoAdapter } from "@backend/surfaces/admin/routes/admin/client-sso/client-sso.adapter";
import { createAuditRepository } from "@backend/surfaces/admin/services/audit/audit.repository";
import { createAdminAuditService } from "@backend/surfaces/admin/services/audit/audit.service";
import { createClientSsoRepository } from "@backend/surfaces/admin/services/client-sso/client-sso.repository";
import type { ClientSsoServiceDeps } from "@backend/surfaces/admin/services/client-sso/client-sso.service";
import { createClientSsoService } from "@backend/surfaces/admin/services/client-sso/client-sso.service";

export function createClientSsoManagement(options: {
  db: DbClient;
  logger: AfterCommitLoggerPort;
  invalidation: ClientSsoServiceDeps["invalidation"];
  sessionTermination?: ClientSsoServiceDeps["sessionTermination"];
}) {
  const service = createClientSsoService({
    sessionTermination: options.sessionTermination,
    client: createClientSsoRepository(options.db),
    uow: createUnitOfWork({
      db: options.db,
      logger: options.logger,
      createTxPorts: (tx) => ({
        client: createClientSsoRepository(tx),
        audit: createAdminAuditService({ auditRepository: createAuditRepository(tx) }),
      }),
    }),
    invalidation: options.invalidation,
    logger: options.logger,
    credentials: {
      create: () => ({
        secret: randomBytes(32).toString("base64url"),
        id: randomUUID(),
        updatedAt: new Date().toISOString(),
      }),
    },
  });
  return { service, ...createClientSsoAdapter(service) };
}
