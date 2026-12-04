import { userDocuments as table } from "@backend/platform/db/schema/public";
import { type UserDocument, UserStatus, UserType } from "@iam/contracts-core";
import type { DocumentSelectionPlan, SelectedDocument } from "@iam/contracts-directory";
import { sql } from "drizzle-orm";
import type { SelectedFieldsFlat } from "drizzle-orm/pg-core";
import { DirectoryIntegrityError } from "../../query/directory-search";
import { clientRoleBucketKey } from "../document";

export const userScalarColumns = {
  subjectIdentifier: table.subjectIdentifier,
  username: table.username,
  name: table.name,
  mobile: table.mobile,
  wxId: table.wxId,
  userType: table.userType,
  status: table.status,
};

const userTypes = new Set<unknown>(Object.values(UserType));
const isText = (value: unknown) => typeof value === "string";
const isNonemptyText = (value: unknown) => typeof value === "string" && value.length > 0;
const isNullableText = (value: unknown) => value === null || isText(value);
const scalarValidators = {
  subjectIdentifier: isNonemptyText,
  username: isNonemptyText,
  name: isNonemptyText,
  mobile: isNullableText,
  wxId: isNullableText,
  userType: (value: unknown) => userTypes.has(value),
  status: (value: unknown) => typeof value === "number" && Object.hasOwn(UserStatus, value),
};

const publicFields = ["isPrimary", "organization", "position", "responsibilities"];

function employmentReadNeeds(plan: DocumentSelectionPlan<UserDocument>) {
  const employments = plan.fields.get("employments");
  const needsRoles = employments !== undefined && (employments.whole || employments.fields.has("roles"));
  const needsPublic =
    employments !== undefined &&
    (employments.whole || Array.from(employments.fields.keys()).some((field) => field !== "roles"));
  return { employments, needsRoles, needsPublic };
}

export function selectUserDocumentFields(
  plan: DocumentSelectionPlan<UserDocument>,
  clientCode: string,
): SelectedFieldsFlat {
  const { needsRoles, needsPublic } = employmentReadNeeds(plan);
  const selection: SelectedFieldsFlat = { userId: table.userId, searchVisible: table.searchVisible };
  for (const field of plan.fields.keys()) {
    if (Object.hasOwn(userScalarColumns, field))
      selection[field] = userScalarColumns[field as keyof typeof userScalarColumns];
  }
  if (plan.fields.has("customAttributes")) {
    // The presence bit distinguishes stored empty/JSON-null attributes from SQL NULL.
    selection.customAttributes = sql`NULLIF(${table.customAttributes}, '{}'::jsonb)`;
    selection.attributesPresent = sql<boolean>`${table.customAttributes} IS NOT NULL`;
  }
  if (needsPublic) selection.publicEmployments = table.publicEmployments;
  if (needsRoles) {
    const key = clientRoleBucketKey(clientCode);
    const clients = sql`${table.employmentRoles}->'clients'`;
    const bucket = sql`(${clients})->(${key}::text)`;
    selection.globalRoles = sql`${table.employmentRoles}->'global'`;
    selection.clientRoleSlots = bucket;
    selection.clientRoleBucketExists = sql<boolean | null>`
      CASE WHEN jsonb_typeof(${clients}) = 'object' THEN (${clients}) ? (${key}::text) END`;
    selection.clientRoleBucketType = sql<string | null>`jsonb_typeof(${bucket})`;
  }
  return selection;
}

export function prepareUserDocumentProjection(plan: DocumentSelectionPlan<UserDocument>) {
  const { employments, needsRoles, needsPublic } = employmentReadNeeds(plan);
  const wholePublic =
    employments !== undefined &&
    !employments.whole &&
    employments.fields.size === publicFields.length &&
    publicFields.every((field) => employments.fields.get(field)?.whole);
  const hasAttributes = plan.fields.has("customAttributes");
  const scalars = Object.keys(userScalarColumns).filter((field) =>
    plan.fields.has(field),
  ) as (keyof typeof userScalarColumns)[];

  return function project(row: Record<string, unknown>): SelectedDocument<UserDocument> {
    const id = typeof row.userId === "number" ? row.userId : undefined;
    if (id === undefined) throw new DirectoryIntegrityError("userId");
    if (row.searchVisible !== true) throw new DirectoryIntegrityError("searchVisible", id);
    const document: Record<string, unknown> = {};
    for (const field of scalars) {
      if (!scalarValidators[field](row[field])) throw new DirectoryIntegrityError(field, id);
      document[field] = row[field];
    }
    if (hasAttributes && (row.customAttributes !== null || row.attributesPresent !== false)) {
      if (!isObject(row.customAttributes)) throw new DirectoryIntegrityError("customAttributes", id);
      document.customAttributes = row.customAttributes;
    }
    let publicEmployments: unknown[] | undefined;
    if (needsPublic) {
      if (!Array.isArray(row.publicEmployments)) throw new DirectoryIntegrityError("employments", id);
      publicEmployments = row.publicEmployments;
      document.employments = publicEmployments;
    }
    if (needsRoles) document.employments = projectEmploymentsWithRoles(row, id, publicEmployments);
    if (wholePublic || (needsRoles && !needsPublic)) {
      return document as SelectedDocument<UserDocument>;
    }
    try {
      return plan.project(document as SelectedDocument<UserDocument>, { requireSelectedFields: true });
    } catch (error) {
      throw new DirectoryIntegrityError("employments", id, error);
    }
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}

function isRoleSlots(value: unknown): value is string[][] {
  return Array.isArray(value) && value.every((slot) => Array.isArray(slot) && slot.every(isNonemptyText));
}

function projectEmploymentsWithRoles(row: Record<string, unknown>, id: number, employments?: unknown[]) {
  const { globalRoles, clientRoleSlots, clientRoleBucketExists, clientRoleBucketType } = row;
  if (
    !isRoleSlots(globalRoles) ||
    (employments !== undefined && globalRoles.length !== employments.length) ||
    (clientRoleBucketExists === false
      ? clientRoleSlots !== null || clientRoleBucketType !== null
      : clientRoleBucketExists !== true ||
        clientRoleBucketType !== "array" ||
        !isRoleSlots(clientRoleSlots) ||
        clientRoleSlots.length !== globalRoles.length)
  ) {
    throw new DirectoryIntegrityError("employments.roles", id);
  }
  const clientRoles = clientRoleBucketExists ? (clientRoleSlots as string[][]) : undefined;
  return globalRoles.map((global, index) => {
    const roles = mergeEmploymentRoles(clientRoles?.[index], global);
    if (employments === undefined) return { roles };
    const employment = employments[index];
    if (!isObject(employment)) throw new DirectoryIntegrityError("employments", id);
    return { ...employment, roles };
  });
}

export function mergeEmploymentRoles(client: string[] | undefined, global: string[]) {
  if (!client?.length) return global;
  return global.length === 0 ? client : [...client, ...global];
}
