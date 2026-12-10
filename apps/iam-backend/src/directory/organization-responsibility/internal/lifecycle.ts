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
  OrganizationResponsibilityAssignmentNotFoundError,
  OrganizationResponsibilityHolderEmploymentUnavailableError,
  OrganizationResponsibilityTypeUnavailableError,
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
import { assertAssignmentSlotAvailable } from "./assignment-slot";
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
    | "lockAssignmentById"
    | "lockAssignmentForResume"
    | "getAssignmentHolder"
    | "getAssignmentEndpoints"
    | "updateLockedAssignmentLifecycle"
  >;
  auditLogWriter: AuditLogWriter;
}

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
      const resume = input.command === ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS.Resume;
      const lockedForResume = resume ? await tx.assignmentStore.lockAssignmentForResume(input.id) : null;
      const assignment = resume ? lockedForResume?.assignment : await tx.assignmentStore.lockAssignmentById(input.id);
      if (assignment == null) throw new OrganizationResponsibilityAssignmentNotFoundError();

      const endpoints = resume
        ? await tx.assignmentStore.getAssignmentEndpoints(assignment.employmentId, {
            id: assignment.targetOrganizationId,
          })
        : null;
      let employment = resume
        ? (endpoints?.employment ?? null)
        : authorization.kind === "scoped"
          ? await tx.assignmentStore.getAssignmentHolder(assignment.employmentId)
          : null;
      if (
        authorization.kind === "scoped" &&
        (employment === null ||
          !tx.assignmentStore.isEndpointPairWithinReadScope({
            readScope: authorization.readScope,
            holderOrganizationId: employment.organizationId,
            targetOrganizationId: assignment.targetOrganizationId,
          }))
      ) {
        authorization.denyMutation({
          operationId: ADMIN_ORGANIZATION_RESPONSIBILITY_LIFECYCLE_OPERATION_IDS[input.command],
          resourceIdentifier: "assignment-request",
          reason: "RESOURCE_OUT_OF_SCOPE",
        });
      }

      const transition = resolveOrganizationResponsibilityAssignmentTransition({
        command: input.command,
        status: assignment.status,
      });
      if (!transition.changed) {
        const state = {
          status: assignment.status,
          startTime: assignment.startTime,
          endTime: assignment.endTime,
        };
        await tx.auditLogWriter.recordAuditLog(
          buildOrganizationResponsibilityAssignmentLifecycleAudit({
            action: ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_AUDIT_ACTIONS[input.command],
            assignment,
            before: state,
            after: state,
            changed: false,
            auditContext,
          }),
        );
        return { changed: false, result: null };
      }

      if (!resume && authorization.kind === "full") {
        employment = await tx.assignmentStore.getAssignmentHolder(assignment.employmentId);
      }
      if (employment === null) throw new OrganizationResponsibilityHolderEmploymentUnavailableError();
      if (lockedForResume !== null && endpoints !== null) {
        const { type } = lockedForResume;
        if (!type?.enabled) throw new OrganizationResponsibilityTypeUnavailableError();
        assertOrganizationResponsibilityAssignmentResumeAvailable({
          holderEmployment: endpoints.employment,
          targetOrganization: endpoints.targetOrganization,
        });
        await assertAssignmentSlotAvailable(tx.assignmentStore, {
          employmentId: assignment.employmentId,
          targetOrganizationId: assignment.targetOrganizationId,
          typeCode: assignment.typeCode,
          assignmentCardinality: type.assignmentCardinality,
          excludeAssignmentId: assignment.id,
          readScope: authorization.readScope,
        });
      }

      const endTime =
        input.command === ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS.End ? deps.clock.nowDate() : null;
      await tx.assignmentStore.updateLockedAssignmentLifecycle({
        assignment,
        status: transition.toStatus,
        endTime,
      });

      await tx.auditLogWriter.recordAuditLog(
        buildOrganizationResponsibilityAssignmentLifecycleAudit({
          action: ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_AUDIT_ACTIONS[input.command],
          assignment,
          before: {
            status: transition.fromStatus,
            startTime: assignment.startTime,
            endTime: assignment.endTime,
          },
          after: {
            status: transition.toStatus,
            startTime: assignment.startTime,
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

export type ManageOrganizationResponsibilityAssignmentLifecycleUseCase = ReturnType<
  typeof createManageOrganizationResponsibilityAssignmentLifecycleUseCase
>;
