import { type AdminAuditContext, adminAuditTransactionOptions } from "@backend/directory/admin/audit";
import { createAdminMutation } from "@backend/directory/admin/mutation";
import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import { createEmploymentLifecycle } from "@backend/directory/assignment-resolution/employment-lifecycle";
import { EmploymentNotEditableError } from "@backend/directory/domain/employment/errors";
import type { SourceTx } from "@backend/platform/unit-of-work";
import { EmploymentStatus, isOpenEmploymentStatus } from "@iam/contracts-core";
import { buildEmploymentAudit } from "./audit";
import {
  assertEmploymentMutationScope,
  type EmploymentMutationAuthorization,
  throwMissingEmployment,
} from "./organization-scope";
import { bindEmploymentParticipants, type EmploymentParticipants } from "./participants";

interface EndEmploymentOptions {
  auditContext?: AdminAuditContext;
  authorization?: EmploymentMutationAuthorization<"admin.employment.end", number>;
}

type EndEmploymentParticipants = Pick<EmploymentParticipants, "assignmentStore" | "auditLogWriter"> & {
  employmentStore: Pick<EmploymentParticipants["employmentStore"], "lockEmploymentById" | "updateEmploymentRecord">;
};

export function createEndEmployment(
  deps: AdminSourceCommandDeps,
  bind: (tx: SourceTx) => EndEmploymentParticipants = bindEmploymentParticipants,
) {
  const mutation = createAdminMutation(deps.uow);
  async function execute({ employmentId }: { employmentId: number }, options: EndEmploymentOptions = {}) {
    const { auditContext, authorization } = options;
    return await mutation.transaction(async (tx) => {
      const participants = bind(tx);
      const { employmentStore, auditLogWriter } = participants;
      const employment = await employmentStore.lockEmploymentById(employmentId);
      const target = { authorization, operationId: "admin.employment.end", resourceIdentifier: employmentId } as const;
      if (employment === null) throwMissingEmployment(target);
      assertEmploymentMutationScope({ ...target, orgId: employment.orgId });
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

      const lifecycle = createEmploymentLifecycle(
        { ...participants, clock: deps.clock },
        { kind: "admin", auditContext },
      );
      const { documentChanges, change, operationDate, transactionTime } = await lifecycle.end(employment, {
        action: "end",
      });
      await auditLogWriter.recordAuditLog(
        buildEmploymentAudit(
          "admin.employment.end",
          employment,
          {
            changed: true,
            fromStatus: employment.status,
            toStatus: EmploymentStatus.Disable,
            endTime: operationDate,
            previousPeriod: change.previousPeriod,
            finalPeriod: change.finalPeriod,
          },
          auditContext,
          transactionTime,
        ),
      );
      await deps.recordUserDocumentChanges(tx, documentChanges);
      return { changed: true, result: null };
    }, adminAuditTransactionOptions(auditContext));
  }

  return { execute };
}

export type EndEmployment = ReturnType<typeof createEndEmployment>;
