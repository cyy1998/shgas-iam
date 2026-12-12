import { type AdminAuditContext, adminAuditTransactionOptions } from "@backend/directory/admin/audit";
import { createAdminMutation } from "@backend/directory/admin/mutation";
import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import {
  createEmploymentLifecycle,
  type EmploymentLifecycleDocumentChange,
} from "@backend/directory/assignment-resolution/employment-lifecycle";
import type { AdminEmploymentAuthorization } from "@backend/directory/authorization/admin";
import { EmploymentNotEditableError } from "@backend/directory/domain/employment/errors";
import type { SourceTx } from "@backend/platform/unit-of-work";
import { EmploymentStatus, isOpenEmploymentStatus } from "@iam/contracts-core";
import { buildEmploymentAudit } from "./audit";
import {
  assertEmploymentMutationScope,
  assertEmploymentOrganizationScope,
  throwMissingEmployment,
} from "./organization-scope";
import { bindEmploymentParticipants, type EmploymentParticipants } from "./participants";
import {
  assertEnabledEmploymentOrganization,
  assertEnabledEmploymentPosition,
  assertOpenEmploymentRelationshipAvailable,
} from "./target-prechecks";

type ChangeEmploymentAvailabilityInput =
  | {
      command: "pause";
      employmentId: number;
    }
  | {
      command: "resume";
      employmentId: number;
      expectedAncestorOrgCode: string;
    };

interface ChangeEmploymentAvailabilityOptions {
  auditContext?: AdminAuditContext;
  authorization?: AdminEmploymentAuthorization;
}

type ChangeEmploymentAvailabilityParticipants = Pick<EmploymentParticipants, "assignmentStore" | "auditLogWriter"> & {
  employmentStore: Pick<
    EmploymentParticipants["employmentStore"],
    "lockEmploymentById" | "getEmploymentParents" | "getOpenEmploymentByUserOrgPosId" | "updateEmploymentRecord"
  >;
  organizationReader: Pick<EmploymentParticipants["organizationReader"], "isOrganizationDescendantOf">;
};

export function createChangeEmploymentAvailabilityUseCase(
  deps: AdminSourceCommandDeps,
  bind: (tx: SourceTx) => ChangeEmploymentAvailabilityParticipants = bindEmploymentParticipants,
) {
  const mutation = createAdminMutation(deps.uow);
  async function execute(input: ChangeEmploymentAvailabilityInput, options: ChangeEmploymentAvailabilityOptions = {}) {
    const { auditContext, authorization } = options;
    return await mutation.transaction(async (sourceTx) => {
      const tx = bind(sourceTx);
      const locked = await tx.employmentStore.lockEmploymentById(input.employmentId);
      const action = input.command === "pause" ? "admin.employment.pause" : "admin.employment.resume";
      if (locked === null) {
        throwMissingEmployment({ authorization, operationId: action, resourceIdentifier: input.employmentId });
      }
      const employment = locked;
      assertEmploymentMutationScope({
        authorization,
        operationId: action,
        resourceIdentifier: employment.id,
        orgId: employment.orgId,
      });
      async function recordAvailabilityChange(
        details: Record<string, unknown>,
        documentChanges: readonly EmploymentLifecycleDocumentChange[],
        eventTime?: Date,
      ) {
        await tx.auditLogWriter.recordAuditLog(
          buildEmploymentAudit(action, employment, details, auditContext, eventTime),
        );
        await deps.recordUserDocumentChanges(sourceTx, documentChanges);
      }

      const noOpStatus = input.command === "pause" ? EmploymentStatus.Pause : EmploymentStatus.Enable;
      if (employment.status === noOpStatus) {
        await tx.auditLogWriter.recordAuditLog(
          buildEmploymentAudit(
            action,
            employment,
            {
              changed: false,
              fromStatus: employment.status,
              toStatus: employment.status,
            },
            auditContext,
          ),
        );
        return { changed: false, result: null };
      }
      const lifecycle = createEmploymentLifecycle({ ...tx, clock: deps.clock }, { kind: "admin", auditContext });
      if (input.command === "pause") {
        if (!isOpenEmploymentStatus(employment.status)) {
          throw new EmploymentNotEditableError("当前任职状态不允许暂停");
        }
        const { change, documentChanges } = await lifecycle.pause(employment);
        await recordAvailabilityChange(change, documentChanges);
        return { changed: true, result: null };
      }

      if (employment.status !== EmploymentStatus.Pause) {
        throw new EmploymentNotEditableError("当前任职状态不允许恢复");
      }
      const { organization, position } = await tx.employmentStore.getEmploymentParents(
        employment.orgId,
        employment.posId,
      );
      assertEnabledEmploymentOrganization(organization);
      assertEnabledEmploymentPosition(position);
      await assertEmploymentOrganizationScope(
        tx.organizationReader,
        organization.id,
        input.expectedAncestorOrgCode,
        "任职组织不属于期望组织范围",
      );

      await assertOpenEmploymentRelationshipAvailable(tx.employmentStore, employment, employment.id);

      const { change, documentChanges, observedAt } = await lifecycle.changeForDate(employment, { action: "resume" });
      await recordAvailabilityChange(change, documentChanges, observedAt);
      return { changed: true, result: null };
    }, adminAuditTransactionOptions(auditContext));
  }

  return { execute };
}

export type ChangeEmploymentAvailabilityUseCase = ReturnType<typeof createChangeEmploymentAvailabilityUseCase>;
