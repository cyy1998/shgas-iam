import {
  assertValidEmploymentPeriod,
  getEmploymentDate,
  getEmploymentStatusForDate,
} from "@backend/directory/domain/employment/employment-date";
import type { Organization } from "@backend/directory/domain/organization";
import { OrganizationNotFoundError } from "@backend/directory/domain/organization";
import type { User } from "@backend/directory/domain/user";
import { UserNotFoundError } from "@backend/directory/domain/user";
import type { UnitOfWorkPort } from "@backend/platform/unit-of-work";
import type { AdminEmploymentAuthorization } from "@backend/surfaces/admin/services/admin-authorization/admin-employment-authorization.type";
import { createAdminMutation } from "@backend/surfaces/admin/services/admin-mutation/admin-mutation";
import type { AdminAuditContext } from "@backend/surfaces/admin/services/audit/audit.context";
import { adminAuditTransactionOptions } from "@backend/surfaces/admin/services/audit/audit.context";
import type { AuditLogWriterPort } from "@backend/surfaces/admin/services/audit/audit.service";
import { buildEmploymentAudit } from "@backend/surfaces/admin/services/audit/events/employment.audit";
import {
  EmploymentAlreadyExistsError,
  EmploymentInvalidPeriodError,
  EmploymentUserDisabledError,
} from "@backend/surfaces/admin/services/employment/contracts";
import type { EmploymentRepository } from "@backend/surfaces/admin/services/employment/employment.repository";
import { assertEmploymentOrganizationScope } from "@backend/surfaces/admin/services/employment/employment-organization-scope";
import type { Position } from "@backend/surfaces/admin/services/position/contracts";
import { PositionNotFoundError } from "@backend/surfaces/admin/services/position/contracts";
import {
  EmploymentStatus,
  isOpenEmploymentStatus,
  OrganizationStatus,
  PositionStatus,
  UserStatus,
} from "@iam/contracts-core";

interface CreateEmploymentInput {
  username: string;
  orgCode: string;
  expectedAncestorOrgCode?: string;
  posCode: string;
  isPrimary?: boolean;
  startTime?: string | null;
  endTime?: string | null;
  description?: string | null;
}

interface CreateEmploymentOptions {
  authorization?: AdminEmploymentAuthorization;
  auditContext?: AdminAuditContext;
}

export interface CreateEmploymentTransactionPorts {
  employmentStore: Pick<
    EmploymentRepository,
    | "createEmploymentRecord"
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
    getPositionByCode: (posCode: string) => Promise<Position | null>;
  };
  userReader: {
    getUserByUsernameForAdmin: (username: string) => Promise<User | null>;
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

export interface CreateEmploymentUseCaseDeps {
  clock: { nowDate: () => Date };
  uow: UnitOfWorkPort<CreateEmploymentTransactionPorts>;
}

export function createCreateEmploymentUseCase(deps: CreateEmploymentUseCaseDeps) {
  const mutation = createAdminMutation(deps.uow);
  async function execute(input: CreateEmploymentInput, options: CreateEmploymentOptions = {}) {
    const { auditContext, authorization } = options;
    return await mutation.transaction(async (tx) => {
      const [user, organization, position] = await Promise.all([
        tx.userReader.getUserByUsernameForAdmin(input.username),
        tx.organizationReader.getOrganizationByCode(input.orgCode),
        tx.positionReader.getPositionByCode(input.posCode),
      ]);
      if (user === null || user.isDelete) {
        throw new UserNotFoundError("用户不存在");
      }
      if (organization === null || organization.status !== OrganizationStatus.Enable || organization.isDelete) {
        throw new OrganizationNotFoundError("组织未启用或不存在");
      }
      if (authorization?.kind === "scoped" && !authorization.organizationIds.includes(organization.id)) {
        authorization.denyMutation({
          operationId: "admin.employment.create",
          resourceIdentifier: input.orgCode,
          reason: "RESOURCE_OUT_OF_SCOPE",
          concealExistence: true,
        });
      }
      if (position === null || position.status !== PositionStatus.Enable || position.isDelete) {
        throw new PositionNotFoundError("岗位未启用或不存在");
      }
      if (user.status === UserStatus.Disable) {
        throw new EmploymentUserDisabledError();
      }
      await assertEmploymentOrganizationScope(
        tx.organizationReader,
        organization.orgCode,
        input.expectedAncestorOrgCode,
        "任职组织不属于期望组织范围",
      );

      const { startTime, endTime = null } = input;
      assertValidEmploymentPeriod({ startTime: startTime ?? null, endTime });
      const existing = await tx.employmentStore.getOpenEmploymentByUserOrgPosId(user.id, organization.id, position.id);
      if (existing !== null) {
        throw new EmploymentAlreadyExistsError();
      }

      const isPrimary = input.isPrimary ?? false;
      const selected = isPrimary
        ? await tx.employmentStore.lockEmploymentsByIds(
            await tx.employmentStore.getOpenPrimaryEmploymentIdsByUserId(user.id),
          )
        : [];
      const observedAt = deps.clock.nowDate();
      const operationDate = getEmploymentDate(observedAt);
      const period = { startTime: startTime === undefined ? operationDate : startTime, endTime };
      const status = getEmploymentStatusForDate(period, operationDate);
      if (status === EmploymentStatus.Disable) {
        throw new EmploymentInvalidPeriodError("任职截止日必须晚于今天");
      }

      const clearedPrimaryEmploymentIds: number[] = [];
      for (const employment of selected) {
        if (employment.isDelete || !employment.isPrimary || !isOpenEmploymentStatus(employment.status)) continue;
        const updated = await tx.employmentStore.updateEmploymentRecord(employment.id, { isPrimary: false });
        if (updated == null) throw new Error("Locked Employment primary update returned no row");
        clearedPrimaryEmploymentIds.push(employment.id);
      }

      const created = await tx.employmentStore.createEmploymentRecord({
        userId: user.id,
        posId: position.id,
        orgId: organization.id,
        isPrimary,
        ...period,
        description: input.description ?? null,
        status,
      });
      if (created == null) throw new Error("Employment insert returned no row");
      await tx.auditLogWriter.recordAuditLog(
        buildEmploymentAudit(
          "admin.employment.create",
          {
            id: created.id,
            userId: user.id,
            posId: position.id,
            orgId: organization.id,
            isPrimary,
            status,
            user: { username: user.username },
            organization: { assignedOrg: { orgCode: organization.orgCode } },
            position: { posCode: position.posCode },
          },
          {
            changed: true,
            clearedPrimaryEmploymentIds,
            startTime: created.startTime,
            endTime: created.endTime,
            description: input.description ?? null,
          },
          auditContext,
          observedAt,
        ),
      );
      await tx.userDocumentInvalidation.recordChanges([{ kind: "employment", userId: user.id }]);
      return { changed: true, result: { id: created.id } };
    }, adminAuditTransactionOptions(auditContext));
  }

  return { execute };
}

export type CreateEmploymentUseCase = ReturnType<typeof createCreateEmploymentUseCase>;
