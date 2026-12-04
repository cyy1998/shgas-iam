import type { AuditLogWriterPort } from "@admin-api/services/audit/audit.service";
import type { Employment } from "@admin-api/services/employment/contracts";
import type { UnitOfWorkPort } from "@iam/unit-of-work";

export interface ManagePrimaryEmploymentTransactionPorts {
  employmentStore: {
    getEmploymentLifecycleContextById: (id: number) => Promise<{ employment: Employment } | null>;
    getOpenPrimaryEmploymentIdsByUserId: (userId: number) => Promise<number[]>;
    lockEmploymentsByIds: (ids: readonly number[]) => Promise<Employment[]>;
    updateEmploymentRecord: (id: number, patch: { isPrimary: boolean }) => Promise<Employment>;
  };
  auditLogWriter: AuditLogWriterPort;
  userDocumentInvalidation: {
    recordChanges: (
      changes: readonly {
        readonly kind: "employment";
        readonly userId: number;
      }[],
    ) => Promise<void>;
  };
}

export interface ManagePrimaryEmploymentUseCaseDeps {
  uow: UnitOfWorkPort<ManagePrimaryEmploymentTransactionPorts>;
}
