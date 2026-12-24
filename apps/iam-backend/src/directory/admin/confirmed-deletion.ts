import { randomUUID } from "node:crypto";
import { createEmploymentLifecycle } from "@backend/directory/assignment-resolution/employment-lifecycle";
import { createOrganizationResponsibilityAssignmentLifecycleStore } from "@backend/directory/assignment-resolution/organization-responsibility/assignment-lifecycle-store";
import type { AdminAuthorizedOperation } from "@backend/directory/authorization/admin";
import type { UserDocumentSourceChange } from "@backend/directory/source-changes";
import type { SourceTx } from "@backend/platform/db";
import { createAuditRepository } from "@backend/platform/db/audit";
import { firstRow } from "@backend/platform/db/query-utils";
import { clientDelegations, employments as employment } from "@backend/platform/db/schema/public";
import {
  type AdminAuditContext,
  buildAdminResourceAudit,
  createAdminAuditWriter,
} from "@backend/platform/runtime/audit";
import { ClientDelegationStatus } from "@iam/contracts-core";
import { eq } from "drizzle-orm";
import { DeletionPreviewExpiredError, type DeletionTarget, lockDeletionImpact } from "./deletion-impact";
import type { AdminSourceCommandDeps } from "./source-command";

export interface DeletionConfirmation {
  targetId: number;
  version: string;
  authorization: AdminAuthorizedOperation;
  auditContext: AdminAuditContext;
}

export async function endConfirmedRelationships(
  tx: SourceTx,
  deps: AdminSourceCommandDeps,
  target: DeletionTarget,
  { targetId, version, authorization, auditContext }: DeletionConfirmation,
) {
  if (target.id !== targetId) throw new DeletionPreviewExpiredError();
  const impact = await lockDeletionImpact(tx.db, target, authorization);
  if (impact.state !== "ready" || impact.version !== version) throw new DeletionPreviewExpiredError();
  const { employments, assignments, delegations } = impact;
  const cause = { kind: target.kind, action: "delete", id: target.id, batchId: randomUUID() } as const;
  const auditLogWriter = createAdminAuditWriter(createAuditRepository(tx.db));
  const lifecycle = createEmploymentLifecycle(
    {
      clock: deps.clock,
      auditLogWriter,
      assignmentStore: createOrganizationResponsibilityAssignmentLifecycleStore(tx.db),
      employmentStore: {
        updateEmploymentRecord: async (id, patch) =>
          firstRow(
            await tx.db.update(employment).set(patch).where(eq(employment.id, id)).returning({ id: employment.id }),
          ),
      },
    },
    { kind: "admin", auditContext },
  );
  const { endedEmployments, transactionTime } = await lifecycle.endForDeletion({ employments, assignments, cause });
  const changes: UserDocumentSourceChange[] = [];
  for (const { employment: row, change } of endedEmployments) {
    await auditLogWriter.recordAuditLog(
      buildAdminResourceAudit(
        "admin.employment.end",
        { type: "employment", id: row.id, name: row.name },
        {
          changed: true,
          userId: row.userId,
          orgId: row.orgId,
          posId: row.posId,
          isPrimary: row.isPrimary,
          ...change,
          cause,
        },
        auditContext,
        transactionTime,
      ),
    );
    changes.push({ kind: "employment", userId: row.userId });
  }
  for (const row of assignments) {
    if (row.userId === null) throw new Error("Missing assignment holder");
    changes.push({ kind: "organization-responsibility-assignment", userId: row.userId });
  }
  for (const row of delegations) {
    const patch = { status: ClientDelegationStatus.Disable };
    const [updated] = await tx.db
      .update(clientDelegations)
      .set(patch)
      .where(eq(clientDelegations.id, row.id))
      .returning({ id: clientDelegations.id });
    if (!updated) throw new Error("Locked delegation update affected no rows");
    await auditLogWriter.recordAuditLog(
      buildAdminResourceAudit(
        "admin.delegation.update",
        { type: "delegation", id: row.id },
        { changed: true, fromStatus: row.status, patch, cause },
        auditContext,
        transactionTime,
      ),
    );
  }
  if (changes.length) await deps.recordUserDocumentChanges(tx, changes);
  return {
    batchId: cause.batchId,
    endedEmployments: employments.length,
    endedAssignments: assignments.length,
    endedDelegations: delegations.length,
  };
}
