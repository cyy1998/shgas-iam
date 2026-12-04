import {
  type AdminAuditContext,
  adminAuditTransactionOptions,
  createAdminAuditWriter,
} from "@backend/directory/admin/audit";
import { createAdminMutation } from "@backend/directory/admin/mutation";
import { endLockedEmployments } from "@backend/directory/assignment-resolution/employment-lifecycle";
import { createOrganizationResponsibilityAssignmentLifecycleStore } from "@backend/directory/assignment-resolution/organization-responsibility/assignment-lifecycle-store";
import { getEmploymentDate } from "@backend/directory/domain/employment/employment-date";
import { EmploymentNotEditableError, EmploymentNotFoundError } from "@backend/directory/domain/employment/errors";
import { createEmploymentAssignmentEndParticipant } from "@backend/directory/organization-responsibility/parent-lifecycle";
import type { UserDocumentSourceChange } from "@backend/directory/source-changes";
import { createAuditRepository } from "@backend/platform/db/audit";
import type { SourceTx, SourceUnitOfWork } from "@backend/platform/unit-of-work";
import { EmploymentStatus, isOpenEmploymentStatus } from "@iam/contracts-core";
import { buildEmploymentAudit } from "./audit";
import { createEmploymentWriteStore } from "./postgres";

type EndEmploymentAuthorization =
  | { kind: "full" }
  | {
      kind: "scoped";
      organizationIds: readonly number[];
      denyMutation: (input: {
        operationId: "admin.employment.end";
        resourceIdentifier: number;
        reason: "RESOURCE_OUT_OF_SCOPE";
        concealExistence: true;
      }) => never;
    };

interface EndEmploymentOptions {
  auditContext?: AdminAuditContext;
  authorization?: EndEmploymentAuthorization;
}

interface EndEmploymentDeps {
  clock: { nowDate: () => Date };
  uow: SourceUnitOfWork;
  recordUserDocumentChange: (
    tx: SourceTx,
    change: UserDocumentSourceChange,
    ...relatedChanges: UserDocumentSourceChange[]
  ) => Promise<void>;
}

export function bindEndEmploymentParticipants(tx: SourceTx) {
  const auditLogWriter = createAdminAuditWriter(createAuditRepository(tx.db));
  return {
    auditLogWriter,
    employmentStore: createEmploymentWriteStore(tx.db),
    responsibilityParentLifecycle: createEmploymentAssignmentEndParticipant({
      assignmentStore: createOrganizationResponsibilityAssignmentLifecycleStore(tx.db),
      auditLogWriter,
    }),
  };
}

export function createEndEmployment(deps: EndEmploymentDeps, bind = bindEndEmploymentParticipants) {
  const mutation = createAdminMutation(deps.uow);
  async function execute({ employmentId }: { employmentId: number }, options: EndEmploymentOptions = {}) {
    const { auditContext, authorization } = options;
    return await mutation.transaction(async (tx) => {
      const { employmentStore, responsibilityParentLifecycle, auditLogWriter } = bind(tx);
      const employment = await employmentStore.lockEmploymentById(employmentId);
      const selectedAssignments =
        employment === null
          ? []
          : await responsibilityParentLifecycle.lockAssignmentsForEmployment({ employmentId, command: "end" });
      if (
        authorization?.kind === "scoped" &&
        (employment === null || !authorization.organizationIds.includes(employment.orgId))
      ) {
        authorization.denyMutation({
          operationId: "admin.employment.end",
          resourceIdentifier: employmentId,
          reason: "RESOURCE_OUT_OF_SCOPE",
          concealExistence: true,
        });
      }
      if (employment === null) throw new EmploymentNotFoundError();
      if (employment.status === EmploymentStatus.Disable) {
        await auditLogWriter.recordAuditLog(
          buildEmploymentAudit(
            "admin.employment.end",
            employment,
            {
              changed: false,
              fromStatus: employment.status,
              toStatus: employment.status,
              endTime: employment.endTime,
            },
            auditContext,
          ),
        );
        return { changed: false, result: null };
      }
      if (!isOpenEmploymentStatus(employment.status)) {
        throw new EmploymentNotEditableError("当前任职状态不允许结束");
      }

      const transactionTime = deps.clock.nowDate();
      const operationDate = getEmploymentDate(transactionTime);
      const {
        documentChanges: [firstChange, ...relatedChanges],
        endedEmployments: [ended],
      } = await endLockedEmployments(employmentStore, {
        userId: employment.userId,
        employments: [employment],
        operationDate,
        endSelectedAssignments: () =>
          responsibilityParentLifecycle.endOpenAssignmentsForEmployment({
            action: "end",
            selectedAssignments,
            auditContext,
            employmentId: employment.id,
            endTime: transactionTime,
          }),
      });
      if (!ended || !firstChange) throw new Error("Locked Employment end did not change the selected row");
      await auditLogWriter.recordAuditLog(
        buildEmploymentAudit(
          "admin.employment.end",
          employment,
          {
            changed: true,
            fromStatus: employment.status,
            toStatus: EmploymentStatus.Disable,
            endTime: operationDate,
            previousPeriod: ended.previousPeriod,
            finalPeriod: ended.finalPeriod,
          },
          auditContext,
          transactionTime,
        ),
      );
      await deps.recordUserDocumentChange(tx, firstChange, ...relatedChanges);
      return { changed: true, result: null };
    }, adminAuditTransactionOptions(auditContext));
  }

  return { execute };
}

export type EndEmployment = ReturnType<typeof createEndEmployment>;
