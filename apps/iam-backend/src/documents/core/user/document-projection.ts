import type { UserDocument } from "@iam/contracts-core";
import { ClientCodeSchema, UserDocumentSchema } from "@iam/contracts-core";
import type { StoredUserDocument } from "./document";
import { clientRoleBucketKey, PublishedUserDocumentSchema, StoredUserDocumentSchema } from "./document";

export function mergeEmploymentRoles(client: string[] | undefined, global: string[]) {
  if (!client?.length) return global;
  return global.length === 0 ? client : [...client, ...global];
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
      roles: mergeEmploymentRoles(
        Object.hasOwn(employment.clientRoles, clientKey) ? employment.clientRoles[clientKey] : undefined,
        employment.globalRoles,
      ),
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
