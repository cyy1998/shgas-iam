import {
  OrganizationDocumentChangedFieldSchema,
  type OrganizationDocumentSourceChange,
} from "@backend/directory/source-changes";
import type { OrganizationDocumentSourceScope } from "@backend/platform/db/schema/public";
import { CustomAttributeCodeSchema } from "@iam/contracts-core/custom-attributes";
import { z } from "zod";
import { DocumentTraceSchema } from "../../trace";

const organizationIdSchema = z.number().int().positive();
export const OrganizationDocumentSourceSchema = z.union([
  z.strictObject({
    ...DocumentTraceSchema.shape,
    organizationId: organizationIdSchema,
    scope: z.enum(["self", "subtree"]),
  }),
  z.strictObject({ ...DocumentTraceSchema.shape, attributeCode: CustomAttributeCodeSchema }),
]);
export type OrganizationDocumentSource = z.infer<typeof OrganizationDocumentSourceSchema>;

export type {
  OrganizationDocumentChangedField,
  OrganizationDocumentSourceChange,
} from "@backend/directory/source-changes";

export function organizationDocumentSources(
  changes: readonly OrganizationDocumentSourceChange[],
): OrganizationDocumentSource[] {
  const scopes = new Map<number, OrganizationDocumentSourceScope>();
  const attributeCodes = new Set<string>();
  for (const change of changes) {
    if (change.kind === "custom-attribute-definition") {
      attributeCodes.add(CustomAttributeCodeSchema.parse(change.attributeCode));
      continue;
    }
    organizationIdSchema.parse(change.organizationId);
    let scope: OrganizationDocumentSourceScope = "self";
    if (change.kind === "updated") {
      const fields = z.array(OrganizationDocumentChangedFieldSchema).parse(change.changedFields);
      if (fields.length === 0) continue;
      if (fields.some((field) => field === "code" || field === "name" || field === "type")) scope = "subtree";
    }
    if (scopes.get(change.organizationId) !== "subtree") scopes.set(change.organizationId, scope);
  }
  return [
    ...[...scopes].sort(([a], [b]) => a - b).map(([organizationId, scope]) => ({ organizationId, scope })),
    ...[...attributeCodes].sort().map((attributeCode) => ({ attributeCode })),
  ];
}
