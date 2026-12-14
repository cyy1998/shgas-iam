import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import { createUserFacts } from "@backend/directory/user/facts";
import type { SourceTx } from "@backend/platform/db";
import { createAuditRepository } from "@backend/platform/db/audit";
import { createAdminAuditWriter } from "@backend/platform/runtime/audit";

export function bindAdminUserParticipants(
  tx: SourceTx,
  recordUserDocumentChanges: AdminSourceCommandDeps["recordUserDocumentChanges"],
) {
  return {
    userRepository: createUserFacts(tx.db),
    auditService: createAdminAuditWriter(createAuditRepository(tx.db)),
    userDocumentInvalidation: {
      recordChanges: (changes: Parameters<typeof recordUserDocumentChanges>[1]) =>
        recordUserDocumentChanges(tx, changes),
    },
  };
}

export type AdminUserParticipants = ReturnType<typeof bindAdminUserParticipants>;
