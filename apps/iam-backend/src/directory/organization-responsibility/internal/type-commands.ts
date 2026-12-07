import {
  type AdminAuditContext,
  adminAuditTransactionOptions,
  buildAdminResourceAudit,
  createAdminAuditWriter,
} from "@backend/directory/admin/audit";
import { createAdminMutation } from "@backend/directory/admin/mutation";
import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import {
  OrganizationResponsibilityTypeCardinalityConflictError,
  OrganizationResponsibilityTypeHasOpenAssignmentsError,
  OrganizationResponsibilityTypeNotFoundError,
} from "@backend/directory/domain/organization-responsibility";
import { createAuditRepository } from "@backend/platform/db/audit";
import { BadRequestError } from "@backend/platform/runtime/errors";
import type { SourceTx } from "@backend/platform/unit-of-work";
import {
  OrganizationResponsibilityAssignmentCardinality,
  type OrganizationResponsibilityTypeCode,
  OrganizationResponsibilityTypeSchema,
} from "@iam/contracts-core";
import { ORGANIZATION_RESPONSIBILITY_TYPE_AUDIT_ACTIONS } from "@iam/contracts-directory";
import type {
  OrganizationResponsibilityTypeCreateDto,
  OrganizationResponsibilityTypeSetEnabledDto,
  OrganizationResponsibilityTypeUpdateDto,
} from "../admin-schema";
import { createTypeStore } from "./postgres";

function buildTypeAudit(
  operation: keyof typeof ORGANIZATION_RESPONSIBILITY_TYPE_AUDIT_ACTIONS,
  { id, code, name }: { id: number; code: string; name: string },
  details: Record<string, unknown>,
  context: AdminAuditContext,
) {
  return buildAdminResourceAudit(
    ORGANIZATION_RESPONSIBILITY_TYPE_AUDIT_ACTIONS[operation],
    { type: "organization_responsibility_type", id, code, name },
    details,
    context,
  );
}

function bindTypeParticipants({ db }: SourceTx) {
  return {
    types: createTypeStore(db),
    audit: createAdminAuditWriter(createAuditRepository(db)),
  };
}

const editableFields = ["name", "description", "assignmentCardinality", "displayOrder"] as const;

export function createOrganizationResponsibilityTypeCommands(deps: AdminSourceCommandDeps) {
  const mutation = createAdminMutation(deps.uow);

  async function lockType(types: ReturnType<typeof createTypeStore>, code: OrganizationResponsibilityTypeCode) {
    const current = await types.lockTypeByCodeForUpdate(code);
    if (current === null) throw new OrganizationResponsibilityTypeNotFoundError();
    return current;
  }

  return {
    async createType(input: OrganizationResponsibilityTypeCreateDto, context: AdminAuditContext) {
      return await mutation.transaction(async (sourceTx) => {
        const { types, audit } = bindTypeParticipants(sourceTx);
        const created = await types.insertType({ ...input, enabled: true });
        const result = OrganizationResponsibilityTypeSchema.parse(created);
        await audit.recordAuditLog(buildTypeAudit("create", created, { changed: true, after: result }, context));
        return { changed: true, result };
      }, adminAuditTransactionOptions(context));
    },

    async updateType({ code, patch }: OrganizationResponsibilityTypeUpdateDto, context: AdminAuditContext) {
      if (!editableFields.some((field) => patch[field] !== undefined)) {
        throw new BadRequestError("至少提交一个组织责任类型更新字段");
      }
      return await mutation.transaction(async (sourceTx) => {
        const { types, audit } = bindTypeParticipants(sourceTx);
        const current = await lockType(types, code);
        const fields = editableFields.filter((field) => patch[field] !== undefined && patch[field] !== current[field]);
        if (fields.length === 0) return { changed: false, result: null };

        if (fields.includes("assignmentCardinality")) {
          if (
            patch.assignmentCardinality === OrganizationResponsibilityAssignmentCardinality.Single &&
            (await types.hasMultipleOpenAssignmentsForAnyTargetOfType(code))
          ) {
            throw new OrganizationResponsibilityTypeCardinalityConflictError();
          }
          await types.lockOpenAssignmentsOfType(code);
        }
        const before = Object.fromEntries(fields.map((field) => [field, current[field]]));
        const after = Object.fromEntries(fields.map((field) => [field, patch[field]]));
        const updated = await types.updateType(current.id, after);
        await audit.recordAuditLog(buildTypeAudit("update", updated, { changed: true, before, after }, context));
        if (fields.includes("name") || fields.includes("displayOrder")) {
          await deps.recordUserDocumentChanges(sourceTx, [
            { kind: "organization-responsibility-type", typeCodes: [code] },
          ]);
        }
        return { changed: true, result: null };
      }, adminAuditTransactionOptions(context));
    },

    async setTypeEnabled({ code, enabled }: OrganizationResponsibilityTypeSetEnabledDto, context: AdminAuditContext) {
      return await mutation.transaction(async (sourceTx) => {
        const { types, audit } = bindTypeParticipants(sourceTx);
        const current = await lockType(types, code);
        const changed = current.enabled !== enabled;
        if (changed) {
          if (!enabled && (await types.hasOpenAssignmentOfType(code))) {
            throw new OrganizationResponsibilityTypeHasOpenAssignmentsError();
          }
          await types.updateType(current.id, { enabled });
        }
        await audit.recordAuditLog(
          buildTypeAudit(
            enabled ? "enable" : "disable",
            current,
            {
              changed,
              before: { enabled: current.enabled },
              after: { enabled },
            },
            context,
          ),
        );
        return { changed, result: null };
      }, adminAuditTransactionOptions(context));
    },
  };
}
