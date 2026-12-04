import type { UnitOfWorkPort } from "@backend/platform/unit-of-work";
import type { AuditLogWriterPort } from "@backend/surfaces/admin/services/audit/audit.service";
import type { Employment } from "@backend/surfaces/admin/services/employment/contracts";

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
