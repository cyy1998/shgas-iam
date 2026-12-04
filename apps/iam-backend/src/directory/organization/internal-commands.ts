import {
  createOrganizationResponsibilityParentLifecycleGuard,
  createOrganizationResponsibilityParentLifecycleReader,
} from "@backend/directory/assignment-resolution/organization-responsibility/parent-lifecycle";
import {
  OrganizationAlreadyExistsError,
  OrganizationCodeExistsError,
  type OrganizationCreateDto,
  OrganizationNotFoundError,
  type OrganizationUpdateDto,
} from "@backend/directory/domain/organization";
import { createOrganizationRepository } from "@backend/directory/repositories/organization.repository";
import type {
  OrganizationDocumentChangedField,
  OrganizationDocumentSourceChange,
  UserDocumentSourceChange,
} from "@backend/directory/source-changes";
import type { DbTransaction } from "@backend/platform/db";
import type { SourceTx, SourceUnitOfWork, SqlSession } from "@backend/platform/unit-of-work";
import { OrganizationStatus } from "@iam/contracts-core";
import type { AuditActor, AuditLogInput } from "@iam/contracts-directory/audit";

interface InternalOrganizationCommandDeps {
  uow: SourceUnitOfWork;
  recordOrganizationDocumentChanges: (
    tx: SourceTx,
    changes: readonly OrganizationDocumentSourceChange[],
  ) => Promise<void>;
  recordUserDocumentChanges: (tx: SourceTx, changes: readonly UserDocumentSourceChange[]) => Promise<void>;
}

export function createInternalOrganizationCommands(
  deps: InternalOrganizationCommandDeps,
  bindRepository = (db: SqlSession) => createOrganizationRepository(db as DbTransaction),
) {
  async function setOrganization(input: OrganizationCreateDto) {
    return await deps.uow.transaction(async (tx) => {
      const repository = bindRepository(tx.db);
      const newOrg = await repository.getAnyOrganizationByCode(input.orgCode);
      const parentOrg = input.parentCode ? await repository.getOrganizationByCode(input.parentCode) : null;
      if (newOrg !== null) {
        throw new OrganizationAlreadyExistsError("待创建组织已存在");
      }
      const created = await repository.setOrganization(input, parentOrg);
      await deps.recordOrganizationDocumentChanges(tx, [{ kind: "created", organizationId: created.id }]);
      return true;
    });
  }

  async function updateOrganization(orgCode: string, data: OrganizationUpdateDto) {
    return await deps.uow.transaction(async (tx) => {
      const repository = bindRepository(tx.db);
      const existing = await repository.getOrganizationByCodeIncludingDisabled(orgCode);
      if (existing === null) {
        throw new OrganizationNotFoundError("组织不存在");
      }
      if (data.orgCode && data.orgCode !== orgCode) {
        const conflict = await repository.getAnyOrganizationByCode(data.orgCode);
        if (conflict !== null) {
          throw new OrganizationCodeExistsError(`组织编码已存在: ${data.orgCode}`);
        }
      }
      const updated = await repository.updateOrganizationByCodeReturningId(orgCode, data);
      if (updated === null) return true;

      if (data.status !== undefined && data.status !== OrganizationStatus.Enable) {
        const guard = createOrganizationResponsibilityParentLifecycleGuard(
          createOrganizationResponsibilityParentLifecycleReader(tx.db as DbTransaction),
        );
        await guard.assertNoOpenAssignmentsTargetingOrganizationSubtree({ organizationId: updated.id });
      }

      // An unlocked precheck can race with a code reassignment or a change to a patched field.
      // Record every explicit field against the stable identity returned by the update.
      const changedFields: OrganizationDocumentChangedField[] = [];
      if (data.orgCode !== undefined) changedFields.push("code");
      if (data.orgName !== undefined) changedFields.push("name");
      if (data.orgType !== undefined) changedFields.push("type");
      if (data.status !== undefined) changedFields.push("status");
      await deps.recordOrganizationDocumentChanges(tx, [
        { kind: "updated", organizationId: updated.id, changedFields },
      ]);
      await deps.recordUserDocumentChanges(tx, [{ kind: "organization", organizationId: updated.id }]);
      return true;
    });
  }

  return { setOrganization, updateOrganization };
}

export type InternalOrganizationCommands = ReturnType<typeof createInternalOrganizationCommands>;

export function buildInternalPurveyorRegisterAudit(
  actor: AuditActor,
  input: { orgCode: string; orgName: string; parentOrg: string | null; orgType: string },
): AuditLogInput {
  return {
    action: "internal.purveyor.register",
    outcome: "success",
    ...actor,
    targetType: "organization",
    targetCode: input.orgCode,
    details: input,
  };
}
