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
import {
  EmploymentAlreadyExistsError,
  EmploymentNotEditableError,
  EmploymentNotFoundError,
  EmploymentUserDisabledError,
  PositionNotFoundError,
} from "@backend/directory/domain/employment/errors";
import type { Organization } from "@backend/directory/domain/organization";
import { OrganizationNotFoundError } from "@backend/directory/domain/organization";
import type { User } from "@backend/directory/domain/user";
import { UserNotFoundError } from "@backend/directory/domain/user";
import { assertEmploymentOrganizationScope } from "@backend/directory/employment/internal/organization-scope";
import { createEmploymentAssignmentEndParticipant } from "@backend/directory/organization-responsibility/parent-lifecycle";
import { type AuditLogWriter, createAuditRepository } from "@backend/platform/db/audit";
import type { SourceTx } from "@backend/platform/unit-of-work";
import {
  EmploymentStatus,
  isOpenEmploymentStatus,
  OrganizationStatus,
  PositionStatus,
  UserStatus,
} from "@iam/contracts-core";
import { buildEmploymentAudit } from "./audit";
import type { EmploymentRepository } from "./postgres";
import {
  createEmploymentOrganizationReader,
  createEmploymentPositionReader,
  createEmploymentRepository,
  createEmploymentUserReader,
} from "./postgres";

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
    | "getEmploymentLifecycleContextById"
    | "getOpenEmploymentByUserOrgPosId"
    | "getOpenPrimaryEmploymentIdsByUserId"
    | "lockEmploymentsByIds"
    | "updateEmploymentRecord"
  >;
  organizationReader: {
    getOrganizationByCode: (orgCode: string) => Promise<Organization | null>;
    isOrganizationDescendantOf: (descendantOrgCode: string, ancestorOrgCode: string) => Promise<boolean>;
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
    function notFound() {
      if (authorization?.kind === "scoped") {
        authorization.denyMutation({
          operationId: "admin.employment.transfer",
          resourceIdentifier: input.employmentId,
          reason: "RESOURCE_OUT_OF_SCOPE",
          concealExistence: true,
        });
      }
      return new EmploymentNotFoundError();
    }
    return await mutation.transaction(async (sourceTx) => {
      const tx = bind(sourceTx);
      const context = await tx.employmentStore.getEmploymentLifecycleContextById(input.employmentId);
      if (context === null) {
        throw notFound();
      }
      const primaryIds = input.isPrimary
        ? await tx.employmentStore.getOpenPrimaryEmploymentIdsByUserId(context.employment.userId)
        : [];
      const selected = await tx.employmentStore.lockEmploymentsByIds([input.employmentId, ...primaryIds]);
      const employment = selected.find((row) => row.id === input.employmentId);
      if (employment === undefined || employment.isDelete) throw notFound();
      if (authorization?.kind === "scoped" && !authorization.organizationIds.includes(employment.orgId))
        throw notFound();
      const selectedAssignments = await tx.responsibilityParentLifecycle.lockAssignmentsForEmployment({
        employmentId: employment.id,
        command: "end",
      });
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
      if (authorization?.kind === "scoped" && !authorization.organizationIds.includes(organization.id)) {
        authorization.denyMutation({
          operationId: "admin.employment.transfer",
          resourceIdentifier: input.newOrgCode,
          reason: "RESOURCE_OUT_OF_SCOPE",
          concealExistence: true,
        });
      }
      if (organization.status !== OrganizationStatus.Enable || organization.isDelete) {
        throw new OrganizationNotFoundError("新任职组织未启用或不存在");
      }
      if (position === null || position.status !== PositionStatus.Enable || position.isDelete) {
        throw new PositionNotFoundError("新岗位未启用或不存在");
      }
      if (user.status === UserStatus.Disable) {
        throw new EmploymentUserDisabledError();
      }
      await assertEmploymentOrganizationScope(
        tx.organizationReader,
        organization.orgCode,
        input.expectedAncestorOrgCode,
        "新任职组织不属于期望组织范围",
      );
      const duplicate = await tx.employmentStore.getOpenEmploymentByUserOrgPosId(
        employment.userId,
        organization.id,
        position.id,
        employment.id,
      );
      if (duplicate !== null) {
        throw new EmploymentAlreadyExistsError();
      }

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
      const clearedPrimaryEmploymentIds: number[] = [];
      if (input.isPrimary) {
        for (const row of selected) {
          if (row.id === employment.id || row.isDelete || !row.isPrimary || !isOpenEmploymentStatus(row.status)) {
            continue;
          }
          const cleared = await tx.employmentStore.updateEmploymentRecord(row.id, { isPrimary: false });
          if (cleared == null) throw new Error("Locked Employment primary update returned no row");
          clearedPrimaryEmploymentIds.push(row.id);
        }
      }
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
      await tx.auditLogWriter.recordAuditLog(
        buildEmploymentAudit(
          "admin.employment.transfer",
          {
            ...employment,
            user: { name: user.name, username: user.username },
            organization:
              context.organization == null
                ? undefined
                : {
                    assignedOrg: {
                      orgCode: context.organization.orgCode,
                      orgName: context.organization.orgName,
                    },
                  },
            position:
              context.position == null
                ? undefined
                : {
                    posCode: context.position.posCode,
                    posName: context.position.posName,
                  },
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
