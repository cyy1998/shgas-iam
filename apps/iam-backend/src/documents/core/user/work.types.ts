import { UserDocumentRebuildReason } from "@backend/platform/db/schema/public";
import { z } from "zod";
import { DOCUMENT_VERSION_PATTERN, isDocumentVersion } from "../version";

export const USER_DOCUMENT_QUEUE_NAME = "user-document";
export const MAX_USER_DOCUMENT_REBUILD_BATCH_SIZE = 100;

export enum UserDocumentJobName {
  ExpandUserDocumentOutbox = "expand-user-document-outbox",
  RebuildUserDocument = "rebuild-user-document",
  RebuildUserDocumentsBatch = "rebuild-user-documents-batch",
}

const UserDocumentJobMetaSchema = z.object({
  reason: z.enum(UserDocumentRebuildReason),
  requestedAt: z.string().datetime().optional(),
  requestId: z.string().min(1).max(128).optional(),
  traceId: z.string().min(1).max(128).optional(),
});
const DocumentVersionSchema = z.string().regex(DOCUMENT_VERSION_PATTERN, "version must be a positive decimal string");

export const UserDocumentJobNameSchema = z.enum(UserDocumentJobName);

export const RebuildUserDocumentJobPayloadSchema = UserDocumentJobMetaSchema.extend({
  userId: z.number().int().positive(),
  version: DocumentVersionSchema,
}).strict();

export type RebuildUserDocumentJobPayload = z.infer<typeof RebuildUserDocumentJobPayloadSchema>;

export const RebuildUserDocumentsBatchJobPayloadSchema = z.strictObject({
  requests: RebuildUserDocumentJobPayloadSchema.array().min(1).max(MAX_USER_DOCUMENT_REBUILD_BATCH_SIZE),
});
export type RebuildUserDocumentsBatchJobPayload = z.infer<typeof RebuildUserDocumentsBatchJobPayloadSchema>;

export const UserDocumentOutboxJobPayloadSchema = z.strictObject({ outboxId: z.uuid() });
export type UserDocumentOutboxJobPayload = z.infer<typeof UserDocumentOutboxJobPayloadSchema>;
export type UserDocumentJobPayload =
  | RebuildUserDocumentJobPayload
  | RebuildUserDocumentsBatchJobPayload
  | UserDocumentOutboxJobPayload;

export interface UserDocumentPostPublicationTarget {
  readonly userId: number;
  readonly version: string;
}

export function assertUserDocumentPostPublicationTarget({ userId, version }: UserDocumentPostPublicationTarget) {
  if (!Number.isSafeInteger(userId) || userId < 1 || !isDocumentVersion(version))
    throw new TypeError("User Document post-publication requires a positive target and canonical version");
}
