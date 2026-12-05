import { createAdminAuditWriter } from "@backend/directory/admin/audit";
import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import { createUserFacts } from "@backend/directory/user/facts";
import { createAuditRepository } from "@backend/platform/db/audit";
import type { SourceTx } from "@backend/platform/unit-of-work";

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
