import {
  type AdminAuditContext,
  adminAuditTransactionOptions,
  createAdminAuditWriter,
} from "@backend/directory/admin/audit";
import { createAdminMutation } from "@backend/directory/admin/mutation";
import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import { endLockedEmployments } from "@backend/directory/assignment-resolution/employment-lifecycle";
import type { OrganizationResponsibilityAssignmentWriteTarget } from "@backend/directory/assignment-resolution/organization-responsibility/assignment-lifecycle";
import { createOrganizationResponsibilityAssignmentLifecycleStore } from "@backend/directory/assignment-resolution/organization-responsibility/assignment-lifecycle-store";
import type { AdminEmploymentAuthorization } from "@backend/directory/authorization/admin";
import { assertValidEmploymentPeriod, getEmploymentDate } from "@backend/directory/domain/employment/employment-date";
import { EmploymentNotEditableError, EmploymentUserDisabledError } from "@backend/directory/domain/employment/errors";
import type { Organization } from "@backend/directory/domain/organization";
import { OrganizationNotFoundError } from "@backend/directory/domain/organization";
import type { User } from "@backend/directory/domain/user";
import { UserNotFoundError } from "@backend/directory/domain/user";
import { createEmploymentAssignmentEndParticipant } from "@backend/directory/organization-responsibility/parent-lifecycle";
import { type AuditLogWriter, createAuditRepository } from "@backend/platform/db/audit";
import type { SourceTx } from "@backend/platform/unit-of-work";
import { EmploymentStatus, isOpenEmploymentStatus, UserStatus } from "@iam/contracts-core";
import { buildEmploymentAudit } from "./audit";
import {
  assertEmploymentMutationScope,
  assertEmploymentOrganizationScope,
  throwMissingEmployment,
} from "./organization-scope";
import type { EmploymentRepository } from "./postgres";
import {
  createEmploymentOrganizationReader,
  createEmploymentPositionReader,
  createEmploymentRepository,
  createEmploymentUserReader,
} from "./postgres";
import { clearLockedPrimaryEmployments, lockPrimaryEmploymentSelection } from "./primary-selection";
import {
  assertEnabledEmploymentOrganization,
  assertEnabledEmploymentPosition,
  assertOpenEmploymentRelationshipAvailable,
} from "./target-prechecks";

interface TransferEmploymentInput {
  employmentId: number;
  newOrgCode: string;
  expectedAncestorOrgCode?: string;
  newPosCode: string;
  isPrimary: boolean;
  endTime?: string | null;
  description?: string | null;
}

interface TransferEmploymentOptions {
  authorization?: AdminEmploymentAuthorization;
  auditContext?: AdminAuditContext;
}

export interface TransferEmploymentParticipants {
  employmentStore: Pick<
    EmploymentRepository,
    | "createEmploymentRecord"
    | "lockEmploymentById"
    | "selectEmploymentAndOpenPrimaryIds"
    | "getOpenEmploymentByUserOrgPosId"
    | "getEmploymentParents"
    | "lockEmploymentsByIds"
    | "updateEmploymentRecord"
  >;
  organizationReader: {
    getOrganizationByCode: (orgCode: string) => Promise<Organization | null>;
    isOrganizationDescendantOf: (descendantOrgId: number, ancestorOrgCode: string) => Promise<boolean>;
  };
  positionReader: {
    getPositionByCode: (
      posCode: string,
    ) => ReturnType<ReturnType<typeof createEmploymentPositionReader>["getPositionByCode"]>;
  };
  userReader: {
    getUserByIdForAdmin: (id: number) => Promise<User | null>;
  };
  auditLogWriter: AuditLogWriter;
  responsibilityParentLifecycle: {
    lockAssignmentsForEmployment: (input: {
      employmentId: number;
      command: "pause" | "end";
    }) => Promise<OrganizationResponsibilityAssignmentWriteTarget[]>;
    endOpenAssignmentsForEmployment: (input: {
      action: "transfer";
      employmentId: number;
      endTime: Date;
      auditContext?: AdminAuditContext;
      selectedAssignments: readonly OrganizationResponsibilityAssignmentWriteTarget[];
    }) => Promise<boolean>;
  };
}

export function bindTransferEmploymentParticipants(tx: SourceTx): TransferEmploymentParticipants {
  const auditLogWriter = createAdminAuditWriter(createAuditRepository(tx.db));
  return {
    employmentStore: createEmploymentRepository(tx.db),
    organizationReader: createEmploymentOrganizationReader(tx.db),
    positionReader: createEmploymentPositionReader(tx.db),
    userReader: createEmploymentUserReader(tx.db),
    responsibilityParentLifecycle: createEmploymentAssignmentEndParticipant({
      assignmentStore: createOrganizationResponsibilityAssignmentLifecycleStore(tx.db),
      auditLogWriter,
    }),
    auditLogWriter,
  };
}

export function createTransferEmploymentUseCase(
  deps: AdminSourceCommandDeps,
  bind = bindTransferEmploymentParticipants,
) {
  const mutation = createAdminMutation(deps.uow);
  async function execute(input: TransferEmploymentInput, options: TransferEmploymentOptions = {}) {
    const { auditContext, authorization } = options;
    const operationId = "admin.employment.transfer";
    return await mutation.transaction(async (sourceTx) => {
      const tx = bind(sourceTx);
      const target = { authorization, operationId, resourceIdentifier: input.employmentId } as const;
      const selected = input.isPrimary
        ? await lockPrimaryEmploymentSelection(tx.employmentStore, input.employmentId)
        : [];
      const employment = input.isPrimary
        ? selected.find((row) => row.id === input.employmentId)
        : await tx.employmentStore.lockEmploymentById(input.employmentId);
      if (employment == null || employment.isDelete) throwMissingEmployment(target);
      assertEmploymentMutationScope({ ...target, orgId: employment.orgId });
      if (!isOpenEmploymentStatus(employment.status)) {
        throw new EmploymentNotEditableError("当前任职状态不允许转岗");
      }
      const [user, organization, position] = await Promise.all([
        tx.userReader.getUserByIdForAdmin(employment.userId),
        tx.organizationReader.getOrganizationByCode(input.newOrgCode),
        tx.positionReader.getPositionByCode(input.newPosCode),
      ]);
      if (user === null || user.isDelete) {
        throw new UserNotFoundError("用户不存在");
      }
      if (organization === null) {
        throw new OrganizationNotFoundError("新任职组织未启用或不存在");
      }
      assertEmploymentMutationScope({
        authorization,
        operationId,
        resourceIdentifier: input.newOrgCode,
        orgId: organization.id,
      });
      assertEnabledEmploymentOrganization(organization, "新任职组织未启用或不存在");
      assertEnabledEmploymentPosition(position, "新岗位未启用或不存在");
      if (user.status === UserStatus.Disable) {
        throw new EmploymentUserDisabledError();
      }
      await assertEmploymentOrganizationScope(
        tx.organizationReader,
        organization.id,
        input.expectedAncestorOrgCode,
        "新任职组织不属于期望组织范围",
      );
      await assertOpenEmploymentRelationshipAvailable(
        tx.employmentStore,
        { userId: employment.userId, orgId: organization.id, posId: position.id },
        employment.id,
      );

      if (input.endTime != null) {
        assertValidEmploymentPeriod({ startTime: getEmploymentDate(deps.clock.nowDate()), endTime: input.endTime });
      }
      const selectedAssignments = await tx.responsibilityParentLifecycle.lockAssignmentsForEmployment({
        employmentId: employment.id,
        command: "end",
      });
      const transactionTime = deps.clock.nowDate();
      const operationDate = getEmploymentDate(transactionTime);
      const newPeriod = { startTime: operationDate, endTime: input.endTime ?? null };
      assertValidEmploymentPeriod(newPeriod);
      const {
        documentChanges,
        endedEmployments: [ended],
      } = await endLockedEmployments(tx.employmentStore, {
        userId: employment.userId,
        employments: [employment],
        operationDate,
        endSelectedAssignments: () =>
          tx.responsibilityParentLifecycle.endOpenAssignmentsForEmployment({
            action: "transfer",
            selectedAssignments,
            auditContext,
            employmentId: employment.id,
            endTime: transactionTime,
          }),
      });
      if (!ended) throw new Error("Locked Employment transfer did not end the selected row");
      const clearedPrimaryEmploymentIds = input.isPrimary
        ? await clearLockedPrimaryEmployments(tx.employmentStore, selected, employment.id)
        : [];
      const created = await tx.employmentStore.createEmploymentRecord({
        userId: employment.userId,
        posId: position.id,
        orgId: organization.id,
        isPrimary: input.isPrimary,
        ...newPeriod,
        description: input.description ?? null,
        status: EmploymentStatus.Enable,
      });
      if (created == null) throw new Error("Employment insert returned no row");
      const sameOrganization = employment.orgId === organization.id;
      const samePosition = employment.posId === position.id;
      const source =
        sameOrganization && samePosition
          ? null
          : await tx.employmentStore.getEmploymentParents(
              sameOrganization ? null : employment.orgId,
              samePosition ? null : employment.posId,
            );
      const sourceOrganization = sameOrganization ? organization : source?.organization;
      const sourcePosition = samePosition ? position : source?.position;
      await tx.auditLogWriter.recordAuditLog(
        buildEmploymentAudit(
          "admin.employment.transfer",
          {
            ...employment,
            user: { name: user.name, username: user.username },
            organization: sourceOrganization ? { assignedOrg: sourceOrganization } : undefined,
            position: sourcePosition ?? undefined,
          },
          {
            changed: true,
            clearedPrimaryEmploymentIds,
            newEmploymentId: created.id,
            newOrgCode: organization.orgCode,
            newPosCode: position.posCode,
            newIsPrimary: input.isPrimary,
            fromStatus: ended.fromStatus,
            toStatus: ended.toStatus,
            previousPeriod: ended.previousPeriod,
            finalPeriod: ended.finalPeriod,
            newPeriod,
            endTime: operationDate,
            startTime: operationDate,
          },
          auditContext,
          transactionTime,
        ),
      );
      await deps.recordUserDocumentChanges(sourceTx, documentChanges);
      return { changed: true, result: { id: created.id } };
    }, adminAuditTransactionOptions(auditContext));
  }

  return { execute };
}

export type TransferEmploymentUseCase = ReturnType<typeof createTransferEmploymentUseCase>;
