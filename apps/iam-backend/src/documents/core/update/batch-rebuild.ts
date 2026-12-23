import type { Database, DbTransaction } from "@backend/platform/db";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import { applyTransactionTimeouts } from "@backend/platform/db/sql";
import type { SQL } from "drizzle-orm";
import { classifyTargets, DocumentPublicationCoverageError, publishDocuments, serializeDocument } from "./documents";
import {
  assertDocumentRebuildRequest,
  DocumentAttemptLostError,
  type DocumentBuildResult,
  type DocumentKind,
  type DocumentPublicationGuard,
  type DocumentRebuildRequest,
  type DocumentRebuildResult,
} from "./types";

export const DEFAULT_DOCUMENT_PUBLICATION_LOCK_TIMEOUT_MS = 5_000;
const PUBLICATION_BATCH_BYTES = 1_048_576;

interface Candidate<Row> {
  request: DocumentRebuildRequest;
  row: Row;
  json: string;
}

export function createDocumentBatchRebuilder<Row extends object>(input: {
  kind: DocumentKind;
  db: Pick<Database, "transaction">;
  clock: { nowDate(): Date };
  batchSize: number;
  buildMany: (
    tx: DbTransaction,
    requests: readonly DocumentRebuildRequest[],
    observedAt: Date,
    signal?: AbortSignal,
  ) => Promise<readonly DocumentBuildResult<Row>[]>;
  assignments: SQL;
  onPublished?: (row: Row) => Promise<void>;
}) {
  if (!Number.isSafeInteger(input.batchSize) || input.batchSize < 1)
    throw new RangeError("Document rebuild requires a positive safe batch size");

  async function rebuild(
    requests: readonly DocumentRebuildRequest[],
    guard: DocumentPublicationGuard,
    signal?: AbortSignal,
  ): Promise<DocumentRebuildResult> {
    const targets = new Set(requests.map((request) => assertDocumentRebuildRequest(request).targetId));
    if (targets.size !== requests.length) throw new TypeError("Document rebuild contains duplicate targets");
    const report: DocumentRebuildResult = { published: [], stale: [], failed: [] };

    try {
      for (let offset = 0; offset < requests.length; offset += input.batchSize) {
        signal?.throwIfAborted();
        const chunk = requests.slice(offset, offset + input.batchSize);
        const { targetsById, current, results } = await input.db.transaction(
          async (tx) => {
            const targetsById = await classifyTargets(tx, input.kind, chunk);
            const current = chunk.filter(({ targetId }) => targetsById.get(targetId));
            signal?.throwIfAborted();
            const results = current.length ? await input.buildMany(tx, current, input.clock.nowDate(), signal) : [];
            return { targetsById, current, results };
          },
          { isolationLevel: "repeatable read", accessMode: "read only" },
        );
        const byTarget = new Map(results.map((result) => [result.targetId, result]));
        if (
          results.length !== current.length ||
          current.some(({ targetId, version }) => byTarget.get(targetId)?.version !== version)
        )
          throw new Error("Document batch result identity or version mismatch");

        const candidates: Candidate<Row>[] = [];
        for (const request of chunk) {
          const result = byTarget.get(request.targetId);
          if (!result) {
            if (targetsById.has(request.targetId)) report.stale.push(request.targetId);
            else
              report.failed.push({
                targetId: request.targetId,
                error: new Error("Document version was never registered"),
              });
          } else if (result.status === "failed") {
            report.failed.push({ targetId: request.targetId, error: result.error });
          } else {
            candidates.push({ request, row: result.row, json: serializeDocument(input.kind, request, result.row) });
          }
        }
        for (const group of publicationBatches(candidates)) await publish(group, guard, report, signal);
      }
    } catch (error) {
      for (const id of report.published) targets.delete(id);
      for (const id of report.stale) targets.delete(id);
      for (const { targetId } of report.failed) targets.delete(targetId);
      for (const targetId of targets) report.failed.push({ targetId, error });
    }
    return report;
  }

  async function publish(
    candidates: Candidate<Row>[],
    guard: DocumentPublicationGuard,
    report: DocumentRebuildResult,
    signal?: AbortSignal,
  ) {
    const deadline = performance.now() + 30_000;
    let retriedAbort = false;

    function remainingBudget() {
      signal?.throwIfAborted();
      const remaining = Math.floor(deadline - performance.now());
      if (remaining < 1) throw new Error("Document publication time budget exceeded");
      return remaining;
    }

    async function attempt(group: Candidate<Row>[]): Promise<void> {
      const batch = group.map(({ request }) => request);
      const payload = `[${group.map(({ json }) => json).join(",")}]`;
      remainingBudget();
      let publicationError: unknown;
      let published: Set<number>;
      try {
        published = await input.db.transaction(async (tx) => {
          const remaining = remainingBudget();
          await applyTransactionTimeouts(tx, {
            statementTimeoutMs: Math.min(remaining, 15_000),
            lockTimeoutMs: Math.min(remaining, DEFAULT_DOCUMENT_PUBLICATION_LOCK_TIMEOUT_MS),
          });
          try {
            await guard(tx, batch);
            remainingBudget();
            const ids = await publishDocuments(tx, input.kind, input.assignments, payload);
            remainingBudget();
            return ids;
          } catch (error) {
            publicationError = error;
            throw error;
          }
        });
      } catch (error) {
        // Only retry the SQL error rethrown after rollback. A lost COMMIT reply is ambiguous.
        if (publicationError === undefined || publicationError !== error) throw error;
        const code = extractPostgresError(error)?.code;
        if ((code === "40P01" || code === "40001") && !retriedAbort) {
          retriedAbort = true;
          return await attempt(group);
        }
        if (
          !(error instanceof DocumentAttemptLostError) &&
          !(error instanceof DocumentPublicationCoverageError) &&
          !code?.startsWith("23") &&
          !code?.startsWith("22") &&
          code !== "P0001"
        )
          throw error;
        const [first] = batch;
        if (batch.length === 1 && first) {
          report.failed.push({ targetId: first.targetId, error });
          return;
        }
        const middle = Math.floor(group.length / 2);
        await attempt(group.slice(0, middle));
        return await attempt(group.slice(middle));
      }
      for (const { targetId } of batch) {
        if (published.has(targetId)) report.published.push(targetId);
        else report.stale.push(targetId);
      }
      const { onPublished } = input;
      if (onPublished) {
        await Promise.allSettled(
          group.filter(({ request }) => published.has(request.targetId)).map(async ({ row }) => await onPublished(row)),
        );
      }
    }
    await attempt(candidates);
  }

  return { rebuild };
}

function* publicationBatches<Row>(candidates: Candidate<Row>[]) {
  let group: Candidate<Row>[] = [];
  let bytes = 2;
  for (const candidate of candidates) {
    const size = Buffer.byteLength(candidate.json);
    if (group.length && bytes + 1 + size > PUBLICATION_BATCH_BYTES) {
      yield group;
      group = [];
      bytes = 2;
    }
    bytes += size + (group.length ? 1 : 0);
    group.push(candidate);
  }
  if (group.length) yield group;
}
