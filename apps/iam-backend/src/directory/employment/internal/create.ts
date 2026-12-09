import {
  type AdminAuditContext,
  adminAuditTransactionOptions,
  createAdminAuditWriter,
} from "@backend/directory/admin/audit";
import { createAdminMutation } from "@backend/directory/admin/mutation";
import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import type { AdminEmploymentAuthorization } from "@backend/directory/authorization/admin";
import {
  assertValidEmploymentPeriod,
  getEmploymentDate,
  getEmploymentStatusForDate,
} from "@backend/directory/domain/employment/employment-date";
import { EmploymentInvalidPeriodError, EmploymentUserDisabledError } from "@backend/directory/domain/employment/errors";
import type { Organization } from "@backend/directory/domain/organization";
import type { User } from "@backend/directory/domain/user";
import { UserNotFoundError } from "@backend/directory/domain/user";
import { type AuditLogWriter, createAuditRepository } from "@backend/platform/db/audit";
import type { SourceTx } from "@backend/platform/unit-of-work";
import { EmploymentStatus, UserStatus } from "@iam/contracts-core";
import { buildEmploymentAudit } from "./audit";
import { assertEmploymentMutationScope, assertEmploymentOrganizationScope } from "./organization-scope";
import type { EmploymentRepository } from "./postgres";
import {
  createEmploymentOrganizationReader,
  createEmploymentPositionReader,
  createEmploymentRepository,
  createEmploymentUserReader,
} from "./postgres";
import { clearLockedPrimaryEmployments } from "./primary-selection";
import {
  assertEnabledEmploymentOrganization,
  assertEnabledEmploymentPosition,
  assertOpenEmploymentRelationshipAvailable,
} from "./target-prechecks";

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

export interface CreateEmploymentParticipants {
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
    isOrganizationDescendantOf: (descendantOrgId: number, ancestorOrgCode: string) => Promise<boolean>;
  };
  positionReader: {
    getPositionByCode: (
      posCode: string,
    ) => ReturnType<ReturnType<typeof createEmploymentPositionReader>["getPositionByCode"]>;
  };
  userReader: {
    getUserByUsernameForAdmin: (username: string) => Promise<User | null>;
  };
  auditLogWriter: AuditLogWriter;
}

export function bindCreateEmploymentParticipants(tx: SourceTx): CreateEmploymentParticipants {
  const auditLogWriter = createAdminAuditWriter(createAuditRepository(tx.db));
  return {
    employmentStore: createEmploymentRepository(tx.db),
    organizationReader: createEmploymentOrganizationReader(tx.db),
    positionReader: createEmploymentPositionReader(tx.db),
    userReader: createEmploymentUserReader(tx.db),
    auditLogWriter,
  };
}

export function createCreateEmploymentUseCase(deps: AdminSourceCommandDeps, bind = bindCreateEmploymentParticipants) {
  const mutation = createAdminMutation(deps.uow);
  async function execute(input: CreateEmploymentInput, options: CreateEmploymentOptions = {}) {
    const { auditContext, authorization } = options;
    return await mutation.transaction(async (sourceTx) => {
      const tx = bind(sourceTx);
      const [user, organization, position] = await Promise.all([
        tx.userReader.getUserByUsernameForAdmin(input.username),
        tx.organizationReader.getOrganizationByCode(input.orgCode),
        tx.positionReader.getPositionByCode(input.posCode),
      ]);
      if (user === null || user.isDelete) {
        throw new UserNotFoundError("用户不存在");
      }
      assertEnabledEmploymentOrganization(organization);
      assertEmploymentMutationScope({
        authorization,
        operationId: "admin.employment.create",
        resourceIdentifier: input.orgCode,
        orgId: organization.id,
      });
      assertEnabledEmploymentPosition(position);
      if (user.status === UserStatus.Disable) {
        throw new EmploymentUserDisabledError();
      }
      await assertEmploymentOrganizationScope(
        tx.organizationReader,
        organization.id,
        input.expectedAncestorOrgCode,
        "任职组织不属于期望组织范围",
      );

      const { startTime, endTime = null } = input;
      assertValidEmploymentPeriod({ startTime: startTime ?? null, endTime });
      await assertOpenEmploymentRelationshipAvailable(tx.employmentStore, {
        userId: user.id,
        orgId: organization.id,
        posId: position.id,
      });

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

      const clearedPrimaryEmploymentIds = await clearLockedPrimaryEmployments(tx.employmentStore, selected);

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
      await deps.recordUserDocumentChanges(sourceTx, [{ kind: "employment", userId: user.id }]);
      return { changed: true, result: { id: created.id } };
    }, adminAuditTransactionOptions(auditContext));
  }

  return { execute };
}

export type CreateEmploymentUseCase = ReturnType<typeof createCreateEmploymentUseCase>;
