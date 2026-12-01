import type { UserDocument } from "@iam/contracts";
import {
  ClientCodeSchema,
  DocumentPaginationSchema,
  UserDocumentQueryableSchema,
  UserDocumentSchema,
  userDocumentSelection,
  userDocumentSorting,
} from "@iam/contracts";
import { userDocuments as table } from "@iam/db/schema";
import type { FilterForShape } from "@iam/filter-engine";
import { createFilterEngine, searchStructureFromSchema } from "@iam/filter-engine";
import type { SQL } from "drizzle-orm";
import { sql } from "drizzle-orm";
import type { StoredUserDocument } from "./document";
import { clientRoleBucketKey, PublishedUserDocumentSchema, StoredUserDocumentSchema } from "./document";

const structure = searchStructureFromSchema(UserDocumentQueryableSchema);
const engine = createFilterEngine(structure);

export type UserDocumentFilter = FilterForShape<typeof structure.fields>;
export const UserDocumentFilterSchema = engine.filterSchema;
export const UserDocumentSearchRequestSchema = DocumentPaginationSchema.safeExtend({
  filter: UserDocumentFilterSchema.optional(),
  select: userDocumentSelection.selectSchema.optional(),
  sort: userDocumentSorting.sortSchema.optional(),
}).strict();

/** The Client is supplied by authentication, never by the Filter AST. */
export function compileUserDocumentFilter(filter: unknown, clientCode: string): SQL {
  const parsed = engine.parse(filter);
  const clientKey = clientRoleBucketKey(ClientCodeSchema.parse(clientCode));
  // Transitional exact view over v2 columns. The public role array is scoped to the authenticated Client.
  return engine.compile(parsed, {
    includeCandidates: false,
    document: sql`jsonb_build_object(
      'subjectIdentifier', ${table.subjectIdentifier},
      'username', ${table.username},
      'name', ${table.name},
      'mobile', ${table.mobile},
      'wxId', ${table.wxId},
      'userType', ${table.userType},
      'status', ${table.status},
      'employments', COALESCE((
        SELECT jsonb_agg(employment.value || jsonb_build_object(
          'roles', COALESCE((${table.employmentRoles}->'clients'->(${clientKey}::text))->(employment.ordinality::int - 1), '[]'::jsonb)
            || ((${table.employmentRoles}->'global')->(employment.ordinality::int - 1))
        ) ORDER BY employment.ordinality)
        FROM jsonb_array_elements(${table.publicEmployments}) WITH ORDINALITY AS employment(value, ordinality)
      ), '[]'::jsonb)
    )`,
  });
}

function projectStoredUserDocument(document: StoredUserDocument, clientCode: string): UserDocument {
  const clientKey = clientRoleBucketKey(clientCode);
  return UserDocumentSchema.parse({
    ...document,
    employments: document.employments.map((employment) => ({
      isPrimary: employment.isPrimary,
      organization: employment.organization,
      position: employment.position,
      responsibilities: employment.responsibilities,
      roles: [
        ...(Object.hasOwn(employment.clientRoles, clientKey) ? employment.clientRoles[clientKey]! : []),
        ...employment.globalRoles,
      ],
    })),
  });
}

export function projectUserDocument(input: StoredUserDocument, clientCode: string): UserDocument {
  ClientCodeSchema.parse(clientCode);
  return projectStoredUserDocument(StoredUserDocumentSchema.parse(input), clientCode);
}

export function projectPublishedUserDocument(input: unknown, clientCode: string): UserDocument | null {
  const { document } = PublishedUserDocumentSchema.parse(input);
  if (document === null) return null;
  ClientCodeSchema.parse(clientCode);
  return projectStoredUserDocument(document, clientCode);
}
