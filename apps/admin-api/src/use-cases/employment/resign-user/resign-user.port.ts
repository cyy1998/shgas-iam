import type { AdminAuditContext } from "@admin-api/services/audit/audit.context";
import type { AuditLogWriterPort } from "@admin-api/services/audit/audit.service";
import type { Employment } from "@admin-api/services/employment/contracts";
import type {
  EmploymentLifecycleDocumentChange,
  LockedEmploymentEndStorePort,
} from "@iam/assignment-resolution/employment-lifecycle";
import type { OrganizationResponsibilityAssignmentWriteTarget } from "@iam/assignment-resolution/organization-responsibility/assignment-lifecycle";
import type { UserStatus } from "@iam/contracts-core";
import type { SubjectAccessMutationReceipt, SubjectAccessTransitionTarget } from "@iam/subject-access";
import type { SubjectAccessLifecycleRunInput } from "@iam/subject-access/lifecycle";
import type { UnitOfWorkPort } from "@iam/unit-of-work";

type ResignUserDocumentChange = EmploymentLifecycleDocumentChange | { readonly kind: "user"; readonly userId: number };

export interface ResignUserTarget {
  id: number;
  subjectIdentifier: string;
  username: string;
  name?: string | null;
  status: UserStatus;
  isDelete: boolean;
}

export interface ResignUserEligibilityReaderPort {
  getUserByUsernameForAdmin: (username: string) => Promise<ResignUserTarget | null>;
  getUserByUsernameIncludingDeletedForAuthorization: (username: string) => Promise<ResignUserTarget | null>;
  getOpenEmploymentOrganizationIdsByUserId: (userId: number) => Promise<number[]>;
  getEndedEmploymentOrganizationIdsByUserId: (userId: number) => Promise<number[]>;
}

export interface ResignUserTransactionPorts {
  auditLogWriter: AuditLogWriterPort;
  employmentStore: LockedEmploymentEndStorePort & {
    getOpenEmploymentIdsByUserId: (userId: number) => Promise<number[]>;
    lockEmploymentsByIds: (ids: readonly number[]) => Promise<Employment[]>;
  };
  responsibilityParentLifecycle: {
    lockAssignmentsForEmployments: (input: {
      employmentIds: readonly number[];
      command: "end";
    }) => Promise<OrganizationResponsibilityAssignmentWriteTarget[]>;
    endOpenAssignmentsForUserResignation: (input: {
      userId: number;
      selectedAssignments: readonly OrganizationResponsibilityAssignmentWriteTarget[];
      endTime: Date;
      auditContext?: AdminAuditContext;
    }) => Promise<boolean>;
  };
  subjectAccessMutation: {
    runMutation: <T>(
      receipt: SubjectAccessMutationReceipt,
      mutation: () => Promise<T>,
      resolveTarget: (result: T) => SubjectAccessTransitionTarget,
    ) => Promise<T>;
  };
  userDocumentInvalidation: {
    recordChanges: (changes: readonly ResignUserDocumentChange[]) => Promise<void>;
  };
  userStore: ResignUserEligibilityReaderPort & {
    lockUserByUsername: (username: string, includeDeleted?: boolean) => Promise<ResignUserTarget | null>;
    updateUserByUsername: (username: string, patch: { status: UserStatus }) => Promise<ResignUserTarget | null>;
  };
}

export interface ResignUserClockPort {
  nowDate: () => Date;
}

export interface ResignUserSessionRevocationPort {
  prepareUserSessionRevocation: (input: {
    userId: number;
    subjectIdentifier: string;
    reason: "user_disabled";
    auditContext?: AdminAuditContext;
  }) => Promise<{
    revoke: (input: { onlySubjectAccessTransitionId?: string }) => Promise<unknown>;
  }>;
}

export interface ResignUserReaderPort extends ResignUserEligibilityReaderPort {}

export interface ResignUserSubjectAccessLifecyclePort {
  run: <Result>(input: SubjectAccessLifecycleRunInput<Result>) => Promise<Result>;
}

export interface ResignUserUseCaseDeps {
  clock: ResignUserClockPort;
  sessionRevocation: ResignUserSessionRevocationPort;
  subjectAccessLifecycle: ResignUserSubjectAccessLifecyclePort;
  uow: UnitOfWorkPort<ResignUserTransactionPorts>;
  userReader: ResignUserReaderPort;
}
