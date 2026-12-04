import {
  type AdminAuditContext,
  adminAuditTransactionOptions,
  buildAdminResourceAudit,
  createAdminAuditWriter,
} from "@backend/directory/admin/audit";
import { createAdminMutation } from "@backend/directory/admin/mutation";
import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import type { OrganizationDocumentSourceChange, UserDocumentSourceChange } from "@backend/directory/source-changes";
import { createAuditRepository } from "@backend/platform/db/audit";
import { BadRequestError, CustomError } from "@backend/platform/runtime/errors";
import type { SourceTx, SourceUnitOfWork } from "@backend/platform/unit-of-work";
import { CommonErrorCode } from "@iam/contracts-core";
import {
  type CustomAttributeDefinition,
  CustomAttributeDefinitionSchema,
  type CustomAttributeOption,
} from "@iam/contracts-core/custom-attributes";
import { HttpStatusCodes } from "@iam/contracts-core/http";
import type {
  DefinitionCreateInput,
  DefinitionKey,
  DefinitionSetEnabledInput,
  DefinitionUpdateInput,
} from "./admin-schema";
import { createCustomAttributeRepository, type DefinitionChanges, type DefinitionRecord } from "./internal/postgres";

export interface CustomAttributeDefinitionCommandDeps {
  uow: SourceUnitOfWork;
  recordUserDocumentChanges: AdminSourceCommandDeps["recordUserDocumentChanges"];
  recordOrganizationDocumentChanges: (
    tx: SourceTx,
    changes: readonly OrganizationDocumentSourceChange[],
  ) => Promise<void>;
}

export function bindCustomAttributeDefinitionParticipants(tx: SourceTx, source: CustomAttributeDefinitionCommandDeps) {
  return {
    definitions: createCustomAttributeRepository(tx.db),
    audit: createAdminAuditWriter(createAuditRepository(tx.db)),
    userDocumentInvalidation: {
      recordChanges: (changes: readonly UserDocumentSourceChange[]) => source.recordUserDocumentChanges(tx, changes),
    },
    organizationDocumentInvalidation: {
      recordChanges: (changes: readonly OrganizationDocumentSourceChange[]) =>
        source.recordOrganizationDocumentChanges(tx, changes),
    },
  };
}

const optionChanges = (valueType: CustomAttributeDefinition["valueType"], options: CustomAttributeOption[]) => {
  if (valueType !== "single_select" && options.length > 0) throw new BadRequestError("仅单选属性可设置选项");
  const byCode = new Map(options.map((option) => [option.code, option]));
  if (byCode.size !== options.length) throw new BadRequestError("单选选项编码重复");
  return byCode;
};

function buildDefinitionAudit(
  operation: "create" | "update" | "enable" | "disable",
  definition: DefinitionRecord,
  context: AdminAuditContext,
  details: Record<string, unknown> = {},
) {
  return buildAdminResourceAudit(
    `admin.custom_attribute_definition.${operation}`,
    { type: "custom_attribute_definition", id: definition.id, code: definition.code },
    { entityType: definition.entityType, attributeCode: definition.code, ...details },
    context,
  );
}

export function createCustomAttributeDefinitionCommands(
  deps: CustomAttributeDefinitionCommandDeps,
  bind = bindCustomAttributeDefinitionParticipants,
) {
  const adminMutation = createAdminMutation(deps.uow);
  const locked = (
    key: DefinitionKey,
    context: AdminAuditContext,
    mutate: (
      tx: ReturnType<typeof bindCustomAttributeDefinitionParticipants>,
      current: DefinitionRecord,
    ) => Promise<{ changed: boolean; result: null }>,
  ) =>
    adminMutation.transaction(async (sourceTx) => {
      const tx = bind(sourceTx, deps);
      const current = await tx.definitions.lock(key);
      if (current === null) {
        throw new CustomError("自定义属性定义不存在", {
          code: CommonErrorCode.NotFound,
          httpStatus: HttpStatusCodes.NOT_FOUND,
        });
      }
      return mutate(tx, current);
    }, adminAuditTransactionOptions(context));

  return {
    async create(input: DefinitionCreateInput, context: AdminAuditContext) {
      const options = input.options ?? [];
      optionChanges(input.valueType, options);
      return await adminMutation.transaction(async (sourceTx) => {
        const tx = bind(sourceTx, deps);
        const definition = await tx.definitions.insert({
          ...input,
          description: input.description ?? null,
          orderNum: input.orderNum ?? 0,
          enabled: true,
          options,
        });
        await tx.audit.recordAuditLog(buildDefinitionAudit("create", definition, context));
        return { changed: true, result: CustomAttributeDefinitionSchema.parse(definition) };
      }, adminAuditTransactionOptions(context));
    },

    async update(input: DefinitionUpdateInput, context: AdminAuditContext) {
      if (Object.keys(input.patch).length === 0) throw new BadRequestError("至少提交一个属性定义更新字段");
      return await locked(input, context, async (tx, current) => {
        const patch: DefinitionChanges = {};
        const { displayName, description, orderNum, options } = input.patch;
        if (displayName !== undefined && displayName !== current.displayName) patch.displayName = displayName;
        if (description !== undefined && description !== current.description) patch.description = description;
        if (orderNum !== undefined && orderNum !== current.orderNum) patch.orderNum = orderNum;
        const optionActions: { optionCode: string; action: "add" | "update" | "enable" | "disable" }[] = [];
        if (options !== undefined) {
          const next = new Map(current.options.map((option) => [option.code, option]));
          for (const [code, option] of optionChanges(current.valueType, options)) {
            const before = next.get(code);
            if (before?.displayName === option.displayName && before.enabled === option.enabled) continue;
            if (!before) optionActions.push({ optionCode: code, action: "add" });
            else {
              if (before.displayName !== option.displayName) optionActions.push({ optionCode: code, action: "update" });
              if (before.enabled !== option.enabled) {
                optionActions.push({ optionCode: code, action: option.enabled ? "enable" : "disable" });
              }
            }
            next.set(code, option);
          }
          if (optionActions.length > 0) patch.options = [...next.values()];
        }
        if (Object.keys(patch).length === 0) return { changed: false, result: null };
        const updated = await tx.definitions.update(current.id, patch);
        if (!updated) throw new Error("Locked Custom Attribute Definition update returned no row");
        await tx.audit.recordAuditLog(
          buildDefinitionAudit("update", updated, context, {
            fields: Object.keys(patch),
            ...(optionActions.length === 0 ? {} : { optionActions }),
          }),
        );
        return { changed: true, result: null };
      });
    },

    async setEnabled(input: DefinitionSetEnabledInput, context: AdminAuditContext) {
      return await locked(input, context, async (tx, current) => {
        const changed = current.enabled !== input.enabled;
        if (changed) {
          const updated = await tx.definitions.update(current.id, { enabled: input.enabled });
          if (!updated) throw new Error("Locked Custom Attribute Definition state update returned no row");
          const { entityType, code: attributeCode } = current;
          await tx.userDocumentInvalidation.recordChanges([
            { kind: "custom-attribute-definition", entityType, attributeCode },
          ]);
          if (entityType === "organization") {
            await tx.organizationDocumentInvalidation.recordChanges([
              { kind: "custom-attribute-definition", attributeCode },
            ]);
          }
        }
        await tx.audit.recordAuditLog(
          buildDefinitionAudit(input.enabled ? "enable" : "disable", current, context, {
            changed,
          }),
        );
        return { changed, result: null };
      });
    },
  };
}

export type CustomAttributeDefinitionCommands = ReturnType<typeof createCustomAttributeDefinitionCommands>;
