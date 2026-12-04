import { OrganizationNotFoundError } from "@backend/directory/domain/organization";
import {
  assertOrganizationResponsibilityAssignmentSlotAvailable,
  getOrganizationResponsibilityParentLifecycleViolation,
  OrganizationResponsibilityAssignmentUnmanageableConflictError,
  OrganizationResponsibilityHolderEmploymentUnavailableError,
  OrganizationResponsibilityTargetOrganizationUnavailableError,
} from "@backend/directory/domain/organization-responsibility";
import type { UnitOfWorkPort } from "@backend/platform/unit-of-work";
import type { AdminOrganizationResponsibilityAuthorization } from "@backend/surfaces/admin/services/admin-authorization/admin-organization-responsibility-authorization.type";
import { createAdminMutation } from "@backend/surfaces/admin/services/admin-mutation/admin-mutation";
import type { AdminAuditContext } from "@backend/surfaces/admin/services/audit/audit.context";
import { adminAuditTransactionOptions } from "@backend/surfaces/admin/services/audit/audit.context";
import type { AuditLogWriterPort } from "@backend/surfaces/admin/services/audit/audit.service";
import { buildOrganizationResponsibilityAssignmentCreateAudit } from "@backend/surfaces/admin/services/audit/events/organization-responsibility-assignment.audit";
import { EmploymentNotFoundError } from "@backend/surfaces/admin/services/employment/contracts";
import type { OrganizationResponsibilityRepository } from "@backend/surfaces/admin/services/organization-responsibility/organization-responsibility.repository";
import type { EmploymentStatus, OrganizationResponsibilityTypeCode, OrganizationStatus } from "@iam/contracts-core";
import { OrganizationResponsibilityAssignmentStatus } from "@iam/contracts-core";

interface CreateOrganizationResponsibilityAssignmentInput {
  employmentId: number;
  targetOrganizationCode: string;
  typeCode: OrganizationResponsibilityTypeCode;
}

interface CreateOrganizationResponsibilityAssignmentOptions {
  auditContext?: AdminAuditContext;
  authorization: AdminOrganizationResponsibilityAuthorization;
}

export interface CreateOrganizationResponsibilityAssignmentTransactionPorts {
  assignmentStore: Pick<
    OrganizationResponsibilityRepository,
    "findOpenAssignmentForSlot" | "createAssignmentRecord" | "isEndpointPairWithinReadScope"
  >;
  auditLogWriter: AuditLogWriterPort;
  employmentReader: {
    getEmploymentForResponsibilityById: (id: number) => Promise<{
      id: number;
      userId: number;
      organizationId: number;
      status: EmploymentStatus;
      isDelete: boolean;
    } | null>;
  };
  organizationReader: {
    getOrganizationForResponsibilityByCode: (orgCode: string) => Promise<{
      id: number;
      orgCode: string;
      status: OrganizationStatus;
      isDelete: boolean;
    } | null>;
  };
  userDocumentInvalidation: {
    recordChanges: (
      changes: readonly {
        readonly kind: "organization-responsibility-assignment";
        readonly userId: number;
      }[],
    ) => Promise<void>;
  };
}

export interface CreateOrganizationResponsibilityAssignmentUseCaseDeps {
  clock: { nowDate: () => Date };
  uow: UnitOfWorkPort<CreateOrganizationResponsibilityAssignmentTransactionPorts>;
}

export function createCreateOrganizationResponsibilityAssignmentUseCase(
  deps: CreateOrganizationResponsibilityAssignmentUseCaseDeps,
) {
  const mutation = createAdminMutation(deps.uow);
  async function execute(
    input: CreateOrganizationResponsibilityAssignmentInput,
    options: CreateOrganizationResponsibilityAssignmentOptions,
  ) {
    const { auditContext, authorization } = options;
    return await mutation.transaction(async (tx) => {
      const employment = await tx.employmentReader.getEmploymentForResponsibilityById(input.employmentId);
      if (employment === null) throw new EmploymentNotFoundError();
      const targetOrganization = await tx.organizationReader.getOrganizationForResponsibilityByCode(
        input.targetOrganizationCode,
      );
      if (targetOrganization === null) throw new OrganizationNotFoundError();
      const endpointsWithinScope = tx.assignmentStore.isEndpointPairWithinReadScope({
        readScope: authorization.readScope,
        holderOrganizationId: employment.organizationId,
        targetOrganizationId: targetOrganization.id,
      });
      if (!endpointsWithinScope) {
        authorization.denyMutation({
          operationId: "admin.organizationResponsibility.createAssignment",
          resourceIdentifier: "create-request",
          reason: "RESOURCE_OUT_OF_SCOPE",
        });
      }
      const parentViolation = getOrganizationResponsibilityParentLifecycleViolation({
        assignmentStatus: OrganizationResponsibilityAssignmentStatus.Enable,
        holderEmploymentStatus: employment.isDelete ? null : employment.status,
        targetOrganizationStatus: targetOrganization.isDelete ? null : targetOrganization.status,
      });
      if (parentViolation === "open-assignment-without-enabled-target")
        throw new OrganizationResponsibilityTargetOrganizationUnavailableError();
      if (parentViolation !== null) throw new OrganizationResponsibilityHolderEmploymentUnavailableError();

      const slot = {
        employmentId: employment.id,
        targetOrganizationId: targetOrganization.id,
        typeCode: input.typeCode,
      };
      const existing = await tx.assignmentStore.findOpenAssignmentForSlot({
        ...slot,
        readScope: authorization.readScope,
      });
      if (existing !== null && !existing.isManageable) {
        throw new OrganizationResponsibilityAssignmentUnmanageableConflictError();
      }
      assertOrganizationResponsibilityAssignmentSlotAvailable({
        typeCode: input.typeCode,
        employmentId: employment.id,
        existing,
      });

      const transactionTime = deps.clock.nowDate();
      const record = {
        ...slot,
        status: OrganizationResponsibilityAssignmentStatus.Enable,
        startTime: transactionTime,
        endTime: null,
      } as const;
      const created = await tx.assignmentStore.createAssignmentRecord(record, authorization.readScope);
      await tx.auditLogWriter.recordAuditLog(
        buildOrganizationResponsibilityAssignmentCreateAudit(
          {
            id: created.id,
            ...record,
          },
          auditContext,
        ),
      );
      await tx.userDocumentInvalidation.recordChanges([
        {
          kind: "organization-responsibility-assignment",
          userId: employment.userId,
        },
      ]);
      return { changed: true, result: { id: created.id } };
    }, adminAuditTransactionOptions(auditContext));
  }

  return { execute };
}

export type CreateOrganizationResponsibilityAssignmentUseCase = ReturnType<
  typeof createCreateOrganizationResponsibilityAssignmentUseCase
>;
