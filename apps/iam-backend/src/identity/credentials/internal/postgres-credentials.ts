import { createAuthUserFacts } from "@backend/directory/user/auth-facts";
import type { SourceTx, SourceUnitOfWork } from "@backend/platform/db";
import { createAuditRepository } from "@backend/platform/db/audit";
import { createAuditLogWriter } from "@backend/platform/runtime/audit";
import type { UnitOfWorkPort } from "@backend/platform/unit-of-work";

export function bindCredentialTransaction(tx: SourceTx) {
  return {
    userRepository: createAuthUserFacts(tx.db),
    auditLogWriter: createAuditLogWriter({ sourceApp: "auth-api", auditRepository: createAuditRepository(tx.db) }),
  };
}

export function credentialUnitOfWork<Participants extends object>(
  source: SourceUnitOfWork,
  bind: (tx: SourceTx) => Participants,
): UnitOfWorkPort<Participants> {
  return {
    transaction: (work, options) =>
      source.transaction((tx) => work({ ...bind(tx), afterCommit: tx.afterCommit }), options),
  };
}
