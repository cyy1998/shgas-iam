import {
  ClientCodeSchema,
  DocumentEmploymentSchema,
  DocumentResponsibilitySchema,
  DocumentUserSchema,
  GLOBAL_ROLE_PREFIX,
  isGlobalRoleCode,
} from "@iam/contracts-core";
import { PublishedCustomAttributesSchema } from "@iam/contracts-core/custom-attributes";
import { z } from "zod";
import { DocumentVersionSchema } from "../version";
import { compareCodes } from "./build/user-document-build.helpers";

export const USER_DOCUMENT_SCHEMA_VERSION = 2;

export function clientRoleBucketKey(clientCode: string) {
  return `c:${clientCode}`;
}

export function clientRoleIndexPrefix(clientCode: string) {
  return `c:${Buffer.byteLength(clientCode, "utf8")}:${clientCode}:`;
}

export function globalRoleIndexKey(roleCode: string) {
  return `g:${roleCode}`;
}

const ClientRoleBucketKeySchema = z
  .string()
  .refine((key) => key.startsWith("c:") && ClientCodeSchema.safeParse(key.slice(2)).success);

const RoleCodeSchema = z
  .string()
  .min(1)
  .refine((code) => !code.includes("\0") && code.isWellFormed() && [...code].length <= 64);
const sortedUnique = (codes: string[]) =>
  codes.every((code, index) => index === 0 || compareCodes(codes[index - 1]!, code) < 0);

export const ClientRolesSchema = z
  .array(RoleCodeSchema.refine((code) => !code.startsWith(GLOBAL_ROLE_PREFIX)))
  .refine(sortedUnique);
export const GlobalRolesSchema = z.array(RoleCodeSchema.refine(isGlobalRoleCode)).refine(sortedUnique);

export function clientRoleBucketsSchema<T extends z.ZodType>(bucket: T) {
  // Check own keys before Zod's record parser skips an unprefixed __proto__ key.
  return z
    .unknown()
    .refine(
      (value) =>
        typeof value === "object" &&
        value !== null &&
        Object.keys(value).every((key) => ClientRoleBucketKeySchema.safeParse(key).success),
    )
    .pipe(z.record(z.string(), bucket));
}

export const StoredDocumentEmploymentSchema = DocumentEmploymentSchema.omit({ roles: true })
  .extend({
    responsibilities: z.array(
      DocumentResponsibilitySchema.safeExtend({ targetOrganization: DocumentEmploymentSchema.shape.organization }),
    ),
    clientRoles: clientRoleBucketsSchema(ClientRolesSchema.min(1)),
    globalRoles: GlobalRolesSchema,
  })
  .strict();

export const StoredUserDocumentSchema = DocumentUserSchema.extend({
  employments: z.array(StoredDocumentEmploymentSchema),
}).strict();

export const PublishedUserDocumentMetadataSchema = z
  .object({
    userId: z.number().int().positive(),
    subjectIdentifier: z.uuid(),
    schemaVersion: z.literal(USER_DOCUMENT_SCHEMA_VERSION),
    sourceVersion: DocumentVersionSchema,
    publishedAt: z.date(),
  })
  .strict();

export const PublishedUserDocumentSchema = PublishedUserDocumentMetadataSchema.extend({
  document: StoredUserDocumentSchema.nullable(),
}).superRefine((publication, context) => {
  if (publication.document !== null && publication.document.subjectIdentifier !== publication.subjectIdentifier) {
    context.addIssue({
      code: "custom",
      path: ["document", "subjectIdentifier"],
      message: "文档主体与发布身份不一致",
    });
  }
});

export const DocumentSubjectFactsSchema = z
  .object({
    profile: z
      .object({
        username: z.string().min(1),
        name: z.string().min(1),
        phone: z.string().nullable(),
        customAttributes: PublishedCustomAttributesSchema,
      })
      .strict(),
    employments: z.array(StoredDocumentEmploymentSchema),
  })
  .strict();

const cacheMetadata = {
  userId: z.number().int().positive(),
  subjectIdentifier: z.uuid(),
  schemaVersion: z.literal(USER_DOCUMENT_SCHEMA_VERSION),
  sourceVersion: DocumentVersionSchema,
  publishedAt: z.iso.datetime(),
};

export const DocumentFactsCacheRecordSchema = z.discriminatedUnion("kind", [
  z.object({ ...cacheMetadata, kind: z.literal("document"), facts: DocumentSubjectFactsSchema }).strict(),
  z.object({ ...cacheMetadata, kind: z.literal("tombstone") }).strict(),
]);

export type StoredUserDocument = z.infer<typeof StoredUserDocumentSchema>;
export type PublishedUserDocument = z.infer<typeof PublishedUserDocumentSchema>;
export type DocumentFactsCacheRecord = z.infer<typeof DocumentFactsCacheRecordSchema>;
export type DocumentSubjectFactsSnapshot = z.infer<typeof DocumentSubjectFactsSchema> & {
  readonly subjectIdentifier: string;
  readonly sourceVersion: string;
};

export type DocumentFactsReadResult =
  | { readonly kind: "missing" }
  | { readonly kind: "tombstone"; readonly record: Extract<DocumentFactsCacheRecord, { kind: "tombstone" }> }
  | {
      readonly kind: "document";
      readonly record: Extract<DocumentFactsCacheRecord, { kind: "document" }>;
      readonly facts: DocumentSubjectFactsSnapshot;
    };

export interface DocumentFactsReaderPort {
  readonly read: (subjectIdentifier: string) => Promise<DocumentFactsReadResult>;
}

export function createDocumentFactsCacheRecord(input: unknown): DocumentFactsCacheRecord {
  const publication = PublishedUserDocumentSchema.parse(input);
  const metadata = {
    userId: publication.userId,
    subjectIdentifier: publication.subjectIdentifier,
    schemaVersion: publication.schemaVersion,
    sourceVersion: publication.sourceVersion,
    publishedAt: publication.publishedAt.toISOString(),
  };
  if (publication.document === null) return { ...metadata, kind: "tombstone" };
  return DocumentFactsCacheRecordSchema.parse({
    ...metadata,
    kind: "document",
    facts: {
      profile: {
        username: publication.document.username,
        name: publication.document.name,
        phone: publication.document.mobile,
        ...(publication.document.customAttributes === undefined
          ? {}
          : { customAttributes: publication.document.customAttributes }),
      },
      employments: publication.document.employments,
    },
  });
}

export function readDocumentFactsRecord(serialized: string | null): DocumentFactsReadResult {
  return toDocumentFactsReadResult(
    serialized === null ? null : DocumentFactsCacheRecordSchema.parse(JSON.parse(serialized)),
  );
}

export function toDocumentFactsReadResult(record: DocumentFactsCacheRecord | null): DocumentFactsReadResult {
  if (record === null) return { kind: "missing" };
  if (record.kind === "tombstone") return { kind: "tombstone", record };
  return {
    kind: "document",
    record,
    facts: { subjectIdentifier: record.subjectIdentifier, sourceVersion: record.sourceVersion, ...record.facts },
  };
}
