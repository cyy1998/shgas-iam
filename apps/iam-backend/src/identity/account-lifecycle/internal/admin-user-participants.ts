import { createAdminAuditWriter } from "@backend/directory/admin/audit";
import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import { createUserFacts } from "@backend/directory/user/facts";
import type { DbTransaction } from "@backend/platform/db";
import { createAuditRepository } from "@backend/platform/db/audit";
import { createSubjectAccessTransitionRepository } from "@backend/platform/db/subject-access-transition";
import type { SourceTx } from "@backend/platform/unit-of-work";

export function bindTransitionMutation(tx: SourceTx) {
  // The legacy transition repository uses SQL only but still declares DbClient.
  const { runMutation } = createSubjectAccessTransitionRepository(tx.db as DbTransaction);
  return { runMutation };
}

export function bindAdminUserParticipants(
  tx: SourceTx,
  recordUserDocumentChanges: AdminSourceCommandDeps["recordUserDocumentChanges"],
) {
  return {
    userRepository: createUserFacts(tx.db),
    auditService: createAdminAuditWriter(createAuditRepository(tx.db)),
    subjectAccessMutation: bindTransitionMutation(tx),
    userDocumentInvalidation: {
      recordChanges: (changes: Parameters<typeof recordUserDocumentChanges>[1]) =>
        recordUserDocumentChanges(tx, changes),
    },
  };
}

export type AdminUserParticipants = ReturnType<typeof bindAdminUserParticipants>;
