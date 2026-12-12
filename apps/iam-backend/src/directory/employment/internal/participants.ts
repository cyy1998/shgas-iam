import { createAdminAuditWriter } from "@backend/directory/admin/audit";
import type { EmploymentAssignmentStore } from "@backend/directory/assignment-resolution/employment-lifecycle";
import { createOrganizationResponsibilityAssignmentLifecycleStore } from "@backend/directory/assignment-resolution/organization-responsibility/assignment-lifecycle-store";
import { createUserFacts } from "@backend/directory/user/facts";
import { createAuditRepository } from "@backend/platform/db/audit";
import type { SourceTx } from "@backend/platform/unit-of-work";
import {
  createEmploymentOrganizationReader,
  createEmploymentPositionReader,
  createEmploymentRepository,
  createEmploymentUserReader,
} from "./postgres";

export function bindEmploymentParticipants(tx: SourceTx) {
  const assignmentStore: EmploymentAssignmentStore = createOrganizationResponsibilityAssignmentLifecycleStore(tx.db);
  return {
    employmentStore: createEmploymentRepository(tx.db),
    assignmentStore,
    organizationReader: createEmploymentOrganizationReader(tx.db),
    positionReader: createEmploymentPositionReader(tx.db),
    userReader: createEmploymentUserReader(tx.db),
    userStore: createUserFacts(tx.db),
    auditLogWriter: createAdminAuditWriter(createAuditRepository(tx.db)),
  };
}

export type EmploymentParticipants = ReturnType<typeof bindEmploymentParticipants>;
