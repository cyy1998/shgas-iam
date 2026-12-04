import type { AdminAuditContext } from "@admin-api/services/audit/audit.context";
import type { AuditLogWriterPort } from "@admin-api/services/audit/audit.service";
import type { Employment } from "@admin-api/services/employment/contracts";
import type {
  EmploymentLifecycleDocumentChange,
  LockedEmploymentEndStorePort,
} from "@iam/assignment-resolution/employment-lifecycle";
import type { OrganizationResponsibilityAssignmentWriteTarget } from "@iam/assignment-resolution/organization-responsibility/assignment-lifecycle";
import type { UnitOfWorkPort } from "@iam/unit-of-work";

export interface EndEmploymentClockPort {
  nowDate: () => Date;
}

export interface EndEmploymentTransactionPorts {
  employmentStore: LockedEmploymentEndStorePort & {
    lockEmploymentLifecycleContextById: (id: number) => Promise<{ employment: Employment } | null>;
  };
  auditLogWriter: AuditLogWriterPort;
  responsibilityParentLifecycle: {
    lockAssignmentsForEmployment: (input: {
      employmentId: number;
      command: "pause" | "end";
    }) => Promise<OrganizationResponsibilityAssignmentWriteTarget[]>;
    endOpenAssignmentsForEmployment: (input: {
      action: "end";
      employmentId: number;
      endTime: Date;
      auditContext?: AdminAuditContext;
      selectedAssignments: readonly OrganizationResponsibilityAssignmentWriteTarget[];
    }) => Promise<boolean>;
  };
  userDocumentInvalidation: {
    recordChanges: (changes: readonly EmploymentLifecycleDocumentChange[]) => Promise<void>;
  };
}

export interface EndEmploymentUseCaseDeps {
  clock: EndEmploymentClockPort;
  uow: UnitOfWorkPort<EndEmploymentTransactionPorts>;
}
