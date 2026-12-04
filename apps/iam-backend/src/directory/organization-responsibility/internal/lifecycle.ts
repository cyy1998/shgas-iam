import {
  type AdminAuditContext,
  adminAuditTransactionOptions,
  createAdminAuditWriter,
} from "@backend/directory/admin/audit";
import { createAdminMutation } from "@backend/directory/admin/mutation";
import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import type { AdminOrganizationResponsibilityAuthorization } from "@backend/directory/authorization/admin";
import { ADMIN_ORGANIZATION_RESPONSIBILITY_LIFECYCLE_OPERATION_IDS } from "@backend/directory/authorization/admin";
import {
  assertOrganizationResponsibilityAssignmentResumeAvailable,
  assertOrganizationResponsibilityAssignmentSlotAvailable,
  OrganizationResponsibilityAssignmentNotFoundError,
  OrganizationResponsibilityAssignmentUnmanageableConflictError,
  OrganizationResponsibilityHolderEmploymentUnavailableError,
  resolveOrganizationResponsibilityAssignmentTransition,
} from "@backend/directory/domain/organization-responsibility";
import { buildOrganizationResponsibilityAssignmentLifecycleAudit } from "@backend/directory/organization-responsibility/internal/audit";
import { type AuditLogWriter, createAuditRepository } from "@backend/platform/db/audit";
import type { SourceTx } from "@backend/platform/unit-of-work";
import type { OrganizationResponsibilityAssignmentLifecycleCommand } from "@iam/contracts-directory";
import {
  ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_AUDIT_ACTIONS,
  ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS,
} from "@iam/contracts-directory";
import type { OrganizationResponsibilityRepository } from "./postgres";
import { createAssignmentStore } from "./postgres";

interface ManageOrganizationResponsibilityAssignmentLifecycleInput {
  id: number;
  command: OrganizationResponsibilityAssignmentLifecycleCommand;
}

interface ManageOrganizationResponsibilityAssignmentLifecycleOptions {
  auditContext?: AdminAuditContext;
  authorization: AdminOrganizationResponsibilityAuthorization;
}

export interface ManageOrganizationResponsibilityAssignmentLifecycleParticipants {
  assignmentStore: Pick<
    OrganizationResponsibilityRepository,
    | "isEndpointPairWithinReadScope"
    | "findOpenAssignmentForSlot"
    | "lockAssignmentLifecycleContextById"
    | "updateLockedAssignmentLifecycle"
  >;
  auditLogWriter: AuditLogWriter;
}

export type OrganizationResponsibilityAssignmentLifecycleContext = NonNullable<
  Awaited<ReturnType<OrganizationResponsibilityRepository["lockAssignmentLifecycleContextById"]>>
>;

export function bindManageOrganizationResponsibilityAssignmentLifecycleParticipants(
  tx: SourceTx,
): ManageOrganizationResponsibilityAssignmentLifecycleParticipants {
  const auditLogWriter = createAdminAuditWriter(createAuditRepository(tx.db));
  const assignmentStore = createAssignmentStore(tx.db);
  return {
    assignmentStore,
    auditLogWriter,
  };
}

export function createManageOrganizationResponsibilityAssignmentLifecycleUseCase(
  deps: AdminSourceCommandDeps,
  bind = bindManageOrganizationResponsibilityAssignmentLifecycleParticipants,
) {
  const mutation = createAdminMutation(deps.uow);
  async function execute(
    input: ManageOrganizationResponsibilityAssignmentLifecycleInput,
    options: ManageOrganizationResponsibilityAssignmentLifecycleOptions,
  ) {
    const { auditContext, authorization } = options;
    return await mutation.transaction(async (sourceTx) => {
      const tx = bind(sourceTx);
      const context = await tx.assignmentStore.lockAssignmentLifecycleContextById(input.id);
      if (context === null) throw new OrganizationResponsibilityAssignmentNotFoundError();
      const employment = context.employment;
      const endpointsWithinScope =
        authorization.kind === "full" ||
        (employment !== null &&
          tx.assignmentStore.isEndpointPairWithinReadScope({
            readScope: authorization.readScope,
            holderOrganizationId: employment.organizationId,
            targetOrganizationId: context.assignment.targetOrganizationId,
          }));
      if (!endpointsWithinScope) {
        authorization.denyMutation({
          operationId: ADMIN_ORGANIZATION_RESPONSIBILITY_LIFECYCLE_OPERATION_IDS[input.command],
          resourceIdentifier: "assignment-request",
          reason: "RESOURCE_OUT_OF_SCOPE",
        });
      }

      const transition = resolveOrganizationResponsibilityAssignmentTransition({
        command: input.command,
        status: context.assignment.status,
      });
      if (!transition.changed) {
        const state = {
          status: context.assignment.status,
          startTime: context.assignment.startTime,
          endTime: context.assignment.endTime,
        };
        await tx.auditLogWriter.recordAuditLog(
          buildOrganizationResponsibilityAssignmentLifecycleAudit({
            action: ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_AUDIT_ACTIONS[input.command],
            assignment: context.assignment,
            before: state,
            after: state,
            changed: false,
            auditContext,
          }),
        );
        return { changed: false, result: null };
      }

      if (employment === null) throw new OrganizationResponsibilityHolderEmploymentUnavailableError();
      if (input.command === ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS.Resume) {
        await assertResumeAvailable(tx, context, authorization);
      }

      const endTime =
        input.command === ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS.End ? deps.clock.nowDate() : null;
      await tx.assignmentStore.updateLockedAssignmentLifecycle({
        assignment: context.assignment,
        status: transition.toStatus,
        endTime,
      });

      await tx.auditLogWriter.recordAuditLog(
        buildOrganizationResponsibilityAssignmentLifecycleAudit({
          action: ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_AUDIT_ACTIONS[input.command],
          assignment: context.assignment,
          before: {
            status: transition.fromStatus,
            startTime: context.assignment.startTime,
            endTime: context.assignment.endTime,
          },
          after: {
            status: transition.toStatus,
            startTime: context.assignment.startTime,
            endTime,
          },
          auditContext,
        }),
      );
      await deps.recordUserDocumentChanges(sourceTx, [
        {
          kind: "organization-responsibility-assignment",
          userId: employment.userId,
        },
      ]);
      return { changed: true, result: null };
    }, adminAuditTransactionOptions(auditContext));
  }

  return { execute };
}

async function assertResumeAvailable(
  tx: ManageOrganizationResponsibilityAssignmentLifecycleParticipants,
  context: OrganizationResponsibilityAssignmentLifecycleContext,
  authorization: ManageOrganizationResponsibilityAssignmentLifecycleOptions["authorization"],
) {
  assertOrganizationResponsibilityAssignmentResumeAvailable({
    holderEmployment: context.employment,
    targetOrganization: context.targetOrganization,
  });
  const assignment = context.assignment;
  const existing = await tx.assignmentStore.findOpenAssignmentForSlot({
    employmentId: assignment.employmentId,
    targetOrganizationId: assignment.targetOrganizationId,
    typeCode: assignment.typeCode,
    excludeAssignmentId: assignment.id,
    readScope: authorization.readScope,
  });
  if (existing !== null && !existing.isManageable)
    throw new OrganizationResponsibilityAssignmentUnmanageableConflictError();
  assertOrganizationResponsibilityAssignmentSlotAvailable({
    typeCode: assignment.typeCode,
    employmentId: assignment.employmentId,
    existing,
  });
}

export type ManageOrganizationResponsibilityAssignmentLifecycleUseCase = ReturnType<
  typeof createManageOrganizationResponsibilityAssignmentLifecycleUseCase
>;
