import { organizationDocuments as table } from "@backend/platform/db/schema/public";
import { OrganizationLevel, OrganizationStatus, OrganizationType } from "@iam/contracts-core";
import type { DocumentSelectionPlan, SelectedDocument } from "@iam/contracts-directory";
import { sql } from "drizzle-orm";
import type { SelectedFieldsFlat } from "drizzle-orm/pg-core";
import { DirectoryIntegrityError } from "../../query/directory-search";
import { organizationDocumentRowSelection } from "../columns";
import type { OrganizationDocument } from "../schema";

export const organizationScalarColumns = {
  code: table.code,
  name: table.name,
  type: table.type,
  level: table.level,
  status: table.status,
  isVirtual: table.isVirtual,
  isEntity: table.isEntity,
};

const types = new Set<unknown>(Object.values(OrganizationType));
const isText = (value: unknown) => typeof value === "string" && value.length > 0;
const isBoolean = (value: unknown) => typeof value === "boolean";
const validators = {
  code: isText,
  name: isText,
  type: (value: unknown) => types.has(value),
  level: (value: unknown) => typeof value === "number" && Object.hasOwn(OrganizationLevel, value),
  status: (value: unknown) => typeof value === "number" && Object.hasOwn(OrganizationStatus, value),
  isVirtual: isBoolean,
  isEntity: isBoolean,
  path: (value: unknown) => Array.isArray(value) && value.length >= 1 && value.length <= OrganizationLevel.Five,
  customAttributes: (value: unknown) =>
    value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype,
};
const selectableColumns = { ...organizationScalarColumns, path: table.path, customAttributes: table.customAttributes };

export function selectOrganizationFields(plan: DocumentSelectionPlan<OrganizationDocument>): SelectedFieldsFlat {
  const selection: SelectedFieldsFlat = { organizationId: table.organizationId, searchVisible: table.searchVisible };
  for (const field of plan.fields.keys()) {
    if (!Object.hasOwn(selectableColumns, field)) throw new Error("Missing Organization Document column");
    selection[field] = selectableColumns[field as keyof typeof selectableColumns];
  }
  if (plan.fields.has("customAttributes")) {
    // The presence bit distinguishes stored empty/JSON-null attributes from SQL NULL.
    selection.customAttributes = sql`NULLIF(${table.customAttributes}, '{}'::jsonb)`;
    selection.attributesPresent = organizationDocumentRowSelection.attributesPresent;
  }
  return selection;
}

export function projectOrganizationFields(
  row: Record<string, unknown>,
  plan: DocumentSelectionPlan<OrganizationDocument>,
) {
  const id = typeof row.organizationId === "number" ? row.organizationId : undefined;
  if (id === undefined) throw new DirectoryIntegrityError("organizationId");
  if (row.searchVisible !== true) throw new DirectoryIntegrityError("searchVisible", id);
  const projected: Record<string, unknown> = {};
  for (const field of plan.fields.keys()) {
    const value = row[field];
    if (field === "customAttributes" && value === null && row.attributesPresent === false) continue;
    if (!validators[field as keyof typeof validators](value)) throw new DirectoryIntegrityError(field, id);
    projected[field] = value;
  }
  try {
    return plan.project(projected as SelectedDocument<OrganizationDocument>, { requireSelectedFields: true });
  } catch (error) {
    throw new DirectoryIntegrityError("path", id, error);
  }
}
