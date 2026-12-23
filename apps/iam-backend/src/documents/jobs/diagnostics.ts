import { DocumentTraceSchema } from "@backend/documents/core/trace";
import { DocumentAttemptLostError, type DocumentKind } from "@backend/documents/core/update";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import { UserDocumentRebuildReason } from "@backend/platform/db/schema/public";
import type { Job, JobResult } from "pg-boss";
import { z } from "zod";
import type { DocumentLogger } from "./queue";

const contextSchema = DocumentTraceSchema.extend({
  targetId: z.number().int().positive().optional(),
  reason: z.enum(UserDocumentRebuildReason).optional(),
});

export function failedDocumentJob(
  logger: DocumentLogger,
  kind: DocumentKind,
  operation: "expansion" | "rebuild" | "check",
  job: Job<unknown>,
  error: unknown,
  status: "failed" | "deadletter" = "failed",
): JobResult {
  const sqlState = extractPostgresError(error)?.code;
  const context = contextSchema.safeParse(job.data);
  let code = `document-${operation}-failed`;
  if (status === "deadletter") code = "invalid-document-job";
  else if (error instanceof DocumentAttemptLostError) code = "attempt-lost";
  else if (sqlState) code = "database-error";
  else if (job.signal?.aborted) code = "aborted";
  else if (error instanceof z.ZodError) code = "invalid-data";
  const output = { ...context.data, kind, operation, error: code, sqlState };
  logger.error({ ...output, jobId: job.id }, `Document ${operation} failed`);
  return { id: job.id, status, output };
}
