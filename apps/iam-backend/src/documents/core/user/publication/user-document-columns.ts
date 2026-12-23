import { userDocuments } from "@backend/platform/db/schema/public";
import {
  DocumentEmploymentSchema,
  DocumentResponsibilitySchema,
  DocumentUserSchema,
  OrganizationLevel,
  OrganizationPathNodeSchema,
} from "@iam/contracts-core";
import { PublishedCustomAttributesSchema } from "@iam/contracts-core/custom-attributes";
import { getColumns, sql } from "drizzle-orm";
import { z } from "zod";
import { compareCodes } from "../build/user-document-build.helpers";
import {
  ClientRolesSchema,
  clientRoleBucketsSchema,
  clientRoleIndexPrefix,
  GlobalRolesSchema,
  globalRoleIndexKey,
  type PublishedUserDocument,
  PublishedUserDocumentMetadataSchema,
  PublishedUserDocumentSchema,
} from "../document";

const {
  requestedVersion: _requestedVersion,
  dirtyAt: _dirtyAt,
  createTime: _createTime,
  updateTime: _updateTime,
  ...publicationColumns
} = getColumns(userDocuments);
const { orgPathCodes, roleKeys, ...authoritativeColumns } = publicationColumns;
export const authoritativeUserDocumentColumns = {
  ...authoritativeColumns,
  jsonNullsAbsent: sql<boolean>`CASE WHEN ${userDocuments.userId} IS NULL THEN NULL ELSE (
    ${userDocuments.customAttributes} IS DISTINCT FROM 'null'::jsonb AND
    ${userDocuments.publicEmployments} IS DISTINCT FROM 'null'::jsonb AND
    ${userDocuments.employmentRoles} IS DISTINCT FROM 'null'::jsonb AND
    ${userDocuments.responsibilityTargetOrgAttrs} IS DISTINCT FROM 'null'::jsonb
  ) END`.as("json_nulls_absent"),
};

export const publishedUserDocumentColumns = { ...authoritativeUserDocumentColumns, orgPathCodes, roleKeys };

export type PublishedUserDocumentRow = Omit<
  typeof userDocuments.$inferSelect,
  "createTime" | "updateTime" | "requestedVersion" | "dirtyAt"
> & {
  jsonNullsAbsent: boolean;
};

const PublicOrganizationSchema = DocumentResponsibilitySchema.shape.targetOrganization
  .safeExtend({ path: z.array(OrganizationPathNodeSchema.strict()).min(1).max(OrganizationLevel.Five) })
  .strict();
const PublicEmploymentSchema = DocumentEmploymentSchema.omit({ roles: true })
  .extend({
    organization: PublicOrganizationSchema.safeExtend({ customAttributes: PublishedCustomAttributesSchema }),
    position: DocumentEmploymentSchema.shape.position.strict(),
    responsibilities: z.array(
      DocumentResponsibilitySchema.extend({
        type: DocumentResponsibilitySchema.shape.type.strict(),
        targetOrganization: PublicOrganizationSchema,
      }).strict(),
    ),
  })
  .strict();
type PublicEmployment = z.infer<typeof PublicEmploymentSchema>;

const EmploymentRolesSchema = z.strictObject({
  global: z.array(GlobalRolesSchema),
  clients: clientRoleBucketsSchema(z.array(ClientRolesSchema)),
});
const ResponsibilityAttributesSchema = z.strictObject({
  employmentIndex: z.number().int().nonnegative(),
  responsibilityIndex: z.number().int().nonnegative(),
  customAttributes: PublishedCustomAttributesSchema.unwrap(),
});
type ResponsibilityAttributes = z.infer<typeof ResponsibilityAttributesSchema>;

const livePayloadSchema = DocumentUserSchema.omit({ subjectIdentifier: true })
  .extend({
    searchVisible: z.literal(true),
    customAttributes: PublishedCustomAttributesSchema.unwrap().nullable(),
    publicEmployments: z.array(PublicEmploymentSchema),
    employmentRoles: EmploymentRolesSchema,
    responsibilityTargetOrgAttrs: z.array(ResponsibilityAttributesSchema).min(1).nullable(),
    orgPathCodes: z.array(z.string()),
    roleKeys: z.array(z.string()),
  })
  .strict();

const tombstonePayload = {
  searchVisible: false as const,
  username: null,
  name: null,
  mobile: null,
  wxId: null,
  userType: null,
  status: null,
  customAttributes: null,
  publicEmployments: null,
  employmentRoles: null,
  responsibilityTargetOrgAttrs: null,
  orgPathCodes: null,
  roleKeys: null,
};

const physicalMetadataSchema = PublishedUserDocumentMetadataSchema.extend({
  // postgres.js decodes SQL NULL and JSON null to the same JavaScript value.
  jsonNullsAbsent: z.literal(true),
});

const liveAuthoritativeRowSchema = physicalMetadataSchema.extend(
  livePayloadSchema.omit({ orgPathCodes: true, roleKeys: true }).shape,
);

const physicalRowSchema = z.discriminatedUnion("searchVisible", [
  physicalMetadataSchema.extend(livePayloadSchema.shape),
  physicalMetadataSchema.extend({
    searchVisible: z.literal(false),
    username: z.null(),
    name: z.null(),
    mobile: z.null(),
    wxId: z.null(),
    userType: z.null(),
    status: z.null(),
    customAttributes: z.null(),
    publicEmployments: z.null(),
    employmentRoles: z.null(),
    responsibilityTargetOrgAttrs: z.null(),
    orgPathCodes: z.null(),
    roleKeys: z.null(),
  }),
]);

export function userDocumentPublicationValues(input: PublishedUserDocument) {
  const { document, ...metadata } = PublishedUserDocumentSchema.parse(input);
  if (document === null) return { ...metadata, ...tombstonePayload };

  const { subjectIdentifier: _identity, customAttributes, employments, ...scalars } = document;
  const global = employments.map(({ globalRoles }) => globalRoles);
  const clients: Record<string, string[][]> = {};
  const privateAttributes: ResponsibilityAttributes[] = [];
  const publicEmployments = employments.map((employment, employmentIndex): PublicEmployment => {
    for (const [key, roles] of Object.entries(employment.clientRoles)) {
      if (!Object.hasOwn(clients, key)) clients[key] = employments.map(() => []);
      clients[key]![employmentIndex] = roles;
    }
    return {
      isPrimary: employment.isPrimary,
      organization: employment.organization,
      position: employment.position,
      responsibilities: employment.responsibilities.map(({ type, targetOrganization }, responsibilityIndex) => {
        const { code, name, type: organizationType, path, customAttributes } = targetOrganization;
        if (customAttributes !== undefined)
          privateAttributes.push({ employmentIndex, responsibilityIndex, customAttributes });
        return { type, targetOrganization: { code, name, type: organizationType, path } };
      }),
    };
  });
  const employmentRoles = { global, clients };
  return {
    ...metadata,
    ...livePayloadSchema.parse({
      ...scalars,
      searchVisible: true,
      customAttributes: customAttributes ?? null,
      publicEmployments,
      employmentRoles,
      responsibilityTargetOrgAttrs: privateAttributes.length ? privateAttributes : null,
      ...deriveIndexArrays(publicEmployments, employmentRoles),
    }),
  };
}

export type UserDocumentPublicationValues = ReturnType<typeof userDocumentPublicationValues>;

/** Check every physical column and cross-column invariant. */
export function parseUserDocumentColumns(input: unknown) {
  const row = physicalRowSchema.parse(input);
  const privateAttributes = new Map<number, Map<number, ResponsibilityAttributes["customAttributes"]>>();
  if (!row.searchVisible) return { row, privateAttributes };
  checkAuthoritativePayload(row, privateAttributes);
  const derived = deriveIndexArrays(row.publicEmployments, row.employmentRoles);
  if (!sameCodes(row.orgPathCodes, derived.orgPathCodes) || !sameCodes(row.roleKeys, derived.roleKeys))
    throw new Error("User Document index arrays are inconsistent");
  return { row, privateAttributes };
}

export function validateLiveUserDocumentAuthority(input: unknown) {
  checkAuthoritativePayload(liveAuthoritativeRowSchema.parse(input));
}

function checkAuthoritativePayload(
  row: z.output<typeof liveAuthoritativeRowSchema>,
  privateAttributes?: Map<number, Map<number, ResponsibilityAttributes["customAttributes"]>>,
) {
  const { publicEmployments, employmentRoles, responsibilityTargetOrgAttrs } = row;
  const { global, clients } = employmentRoles;
  if (
    global.length !== publicEmployments.length ||
    Object.values(clients).some(
      (slots) => slots.length !== publicEmployments.length || slots.every((roles) => !roles.length),
    )
  )
    throw new Error("User Document role slots are inconsistent");

  let previous: ResponsibilityAttributes | undefined;
  for (const entry of responsibilityTargetOrgAttrs ?? []) {
    const { employmentIndex, responsibilityIndex } = entry;
    if (
      !publicEmployments[employmentIndex]?.responsibilities[responsibilityIndex] ||
      (previous &&
        (employmentIndex < previous.employmentIndex ||
          (employmentIndex === previous.employmentIndex && responsibilityIndex <= previous.responsibilityIndex)))
    )
      throw new Error("User Document responsibility attributes have invalid indexes");
    if (privateAttributes) {
      const employmentAttributes = privateAttributes.get(employmentIndex) ?? new Map();
      employmentAttributes.set(responsibilityIndex, entry.customAttributes);
      privateAttributes.set(employmentIndex, employmentAttributes);
    }
    previous = entry;
  }
}

/** Restore the complete document, including properties used only by Subject Facts. */
export function parsePublishedUserDocumentRow(input: unknown): PublishedUserDocument {
  const { row, privateAttributes } = parseUserDocumentColumns(input);
  const { userId, subjectIdentifier, schemaVersion, sourceVersion, publishedAt } = row;
  const metadata = { userId, subjectIdentifier, schemaVersion, sourceVersion, publishedAt };
  if (!row.searchVisible) return { ...metadata, document: null };
  const { username, name, mobile, wxId, userType, status, customAttributes, publicEmployments, employmentRoles } = row;
  const { global, clients } = employmentRoles;

  return {
    ...metadata,
    document: {
      subjectIdentifier,
      username,
      name,
      mobile,
      wxId,
      userType,
      status,
      ...(customAttributes === null ? {} : { customAttributes }),
      employments: publicEmployments.map((employment, index) => {
        const attributes = privateAttributes.get(index);
        return {
          ...employment,
          responsibilities:
            attributes === undefined
              ? employment.responsibilities
              : employment.responsibilities.map((responsibility, responsibilityIndex) => {
                  const customAttributes = attributes.get(responsibilityIndex);
                  return customAttributes === undefined
                    ? responsibility
                    : {
                        ...responsibility,
                        targetOrganization: { ...responsibility.targetOrganization, customAttributes },
                      };
                }),
          clientRoles: Object.fromEntries(
            Object.entries(clients).flatMap(([key, slots]) => (slots[index]!.length ? [[key, slots[index]!]] : [])),
          ),
          globalRoles: global[index]!,
        };
      }),
    },
  };
}

function deriveIndexArrays(employments: PublicEmployment[], roles: z.infer<typeof EmploymentRolesSchema>) {
  const orgPathCodes = new Set<string>();
  for (const employment of employments) {
    for (const node of employment.organization.path) orgPathCodes.add(node.code);
  }
  const roleKeys = new Set<string>();
  for (const slots of roles.global) {
    for (const code of slots) roleKeys.add(globalRoleIndexKey(code));
  }
  for (const [key, slots] of Object.entries(roles.clients)) {
    const clientCode = key.slice(2);
    const prefix = clientRoleIndexPrefix(clientCode);
    for (const codes of slots) {
      for (const code of codes) roleKeys.add(prefix + code);
    }
  }
  return { orgPathCodes: [...orgPathCodes].sort(compareCodes), roleKeys: [...roleKeys].sort(compareCodes) };
}

function sameCodes(left: string[], right: string[]) {
  return left.length === right.length && left.every((code, index) => code === right[index]);
}
