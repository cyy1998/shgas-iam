import {
  type AdminAuditContext,
  adminAuditTransactionOptions,
  createAdminAuditWriter,
} from "@backend/directory/admin/audit";
import { createAdminMutation } from "@backend/directory/admin/mutation";
import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import type { AdminOrganizationResponsibilityAuthorization } from "@backend/directory/authorization/admin";
import { EmploymentNotFoundError } from "@backend/directory/domain/employment/errors";
import { OrganizationNotFoundError } from "@backend/directory/domain/organization";
import {
  assertOrganizationResponsibilityAssignmentSlotAvailable,
  getOrganizationResponsibilityParentLifecycleViolation,
  OrganizationResponsibilityAssignmentUnmanageableConflictError,
  OrganizationResponsibilityHolderEmploymentUnavailableError,
  OrganizationResponsibilityTargetOrganizationUnavailableError,
} from "@backend/directory/domain/organization-responsibility";
import { buildOrganizationResponsibilityAssignmentCreateAudit } from "@backend/directory/organization-responsibility/internal/audit";
import { type AuditLogWriter, createAuditRepository } from "@backend/platform/db/audit";
import type { SourceTx } from "@backend/platform/unit-of-work";
import type { OrganizationResponsibilityTypeCode } from "@iam/contracts-core";
import { OrganizationResponsibilityAssignmentStatus } from "@iam/contracts-core";
import type { OrganizationResponsibilityRepository } from "./postgres";
import { createAssignmentStore } from "./postgres";

interface CreateOrganizationResponsibilityAssignmentInput {
  employmentId: number;
  targetOrganizationCode: string;
  typeCode: OrganizationResponsibilityTypeCode;
}

interface CreateOrganizationResponsibilityAssignmentOptions {
  auditContext?: AdminAuditContext;
  authorization: AdminOrganizationResponsibilityAuthorization;
}

export interface CreateOrganizationResponsibilityAssignmentParticipants {
  assignmentStore: Pick<
    OrganizationResponsibilityRepository,
    | "findOpenAssignmentForSlot"
    | "createAssignmentRecord"
    | "isEndpointPairWithinReadScope"
    | "getEmploymentForResponsibilityById"
    | "getOrganizationForResponsibilityByCode"
  >;
  auditLogWriter: AuditLogWriter;
}

export function bindCreateOrganizationResponsibilityAssignmentParticipants(
  tx: SourceTx,
): CreateOrganizationResponsibilityAssignmentParticipants {
  const auditLogWriter = createAdminAuditWriter(createAuditRepository(tx.db));
  return {
    assignmentStore: createAssignmentStore(tx.db),
    auditLogWriter,
  };
}

export function createCreateOrganizationResponsibilityAssignmentUseCase(
  deps: AdminSourceCommandDeps,
  bind = bindCreateOrganizationResponsibilityAssignmentParticipants,
) {
  const mutation = createAdminMutation(deps.uow);
  async function execute(
    input: CreateOrganizationResponsibilityAssignmentInput,
    options: CreateOrganizationResponsibilityAssignmentOptions,
  ) {
    const { auditContext, authorization } = options;
    return await mutation.transaction(async (sourceTx) => {
      const tx = bind(sourceTx);
      const employment = await tx.assignmentStore.getEmploymentForResponsibilityById(input.employmentId);
      if (employment === null) throw new EmploymentNotFoundError();
      const targetOrganization = await tx.assignmentStore.getOrganizationForResponsibilityByCode(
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
      await deps.recordUserDocumentChanges(sourceTx, [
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
