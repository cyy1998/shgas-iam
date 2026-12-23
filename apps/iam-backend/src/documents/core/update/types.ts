import type { DbTransaction } from "@backend/platform/db";
import { isDocumentVersion } from "../version";

export type DocumentKind = "user" | "organization";

export interface DocumentRebuildRequest {
  readonly targetId: number;
  readonly version: string;
}

export function assertDocumentRebuildRequest(value: DocumentRebuildRequest): DocumentRebuildRequest {
  if (!Number.isSafeInteger(value.targetId) || value.targetId < 1 || !isDocumentVersion(value.version))
    throw new TypeError("Document rebuild requires a positive target and canonical version");
  return value;
}

export class DocumentAttemptLostError extends Error {
  constructor() {
    super("Document attempt no longer active");
  }
}

export type DocumentPublicationGuard = (tx: DbTransaction, batch: readonly DocumentRebuildRequest[]) => Promise<void>;

export interface DocumentRebuildResult {
  published: number[];
  stale: number[];
  failed: { targetId: number; error: unknown }[];
}

export type DocumentBuildResult<Row> = DocumentRebuildRequest &
  ({ status: "built"; row: Row } | { status: "failed"; error: unknown });
