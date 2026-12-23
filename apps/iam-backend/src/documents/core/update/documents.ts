import type { DbTransaction, SqlSession } from "@backend/platform/db";
import { organizationDocuments, userDocuments } from "@backend/platform/db/schema/public";
import { type SQL, sql } from "drizzle-orm";
import type { DocumentKind, DocumentRebuildRequest } from "./types";

const SQL_TARGET_BATCH_SIZE = 1_000;

const documents = {
  user: { table: userDocuments, id: sql.identifier(userDocuments.userId.name) },
  organization: { table: organizationDocuments, id: sql.identifier(organizationDocuments.organizationId.name) },
};

export async function registerRebuilds(
  tx: SqlSession,
  kind: DocumentKind,
  ids: readonly number[],
  observedAt: Date,
): Promise<DocumentRebuildRequest[]> {
  const { table, id } = documents[kind];
  const targets = [...new Set(ids)].sort((a, b) => a - b);
  if (targets.some((target) => !Number.isSafeInteger(target) || target < 1))
    throw new TypeError("Document rebuild requires positive target IDs");
  const registered: DocumentRebuildRequest[] = [];
  for (let offset = 0; offset < targets.length; offset += SQL_TARGET_BATCH_SIZE) {
    const batch = targets.slice(offset, offset + SQL_TARGET_BATCH_SIZE);
    const rows = await tx.execute<{ targetId: number; version: string }>(sql`INSERT INTO ${table} AS d
      (${id}, requested_version, dirty_at, search_visible)
      SELECT target_id, 1, ${observedAt.toISOString()}::timestamp, false
      FROM unnest(${sql.param(batch)}::integer[]) AS targets(target_id)
      ORDER BY target_id
      ON CONFLICT (${id}) DO UPDATE SET
        requested_version = d.requested_version + 1,
        dirty_at = coalesce(d.dirty_at, excluded.dirty_at)
      RETURNING ${id} AS "targetId", requested_version::text AS version`);
    if (rows.length !== batch.length) throw new Error("Document registration skipped a target");
    registered.push(...rows);
  }
  return registered.sort((a, b) => a.targetId - b.targetId);
}

export async function classifyTargets(tx: DbTransaction, kind: DocumentKind, batch: readonly DocumentRebuildRequest[]) {
  const { table, id } = documents[kind];
  const rows = await tx.execute<{ targetId: number; pending: boolean }>(sql`SELECT d.${id} AS "targetId",
      d.requested_version = r.version AND d.source_version IS DISTINCT FROM r.version AS pending
    FROM ${table} d
    JOIN unnest(${sql.param(batch.map((r) => r.targetId))}::integer[],
                ${sql.param(batch.map((r) => r.version))}::bigint[]) AS r(target_id, version)
      ON d.${id} = r.target_id AND d.requested_version >= r.version`);
  return new Map(rows.map(({ targetId, pending }) => [targetId, pending]));
}

export class DocumentPublicationCoverageError extends Error {}

export async function publishDocuments(tx: DbTransaction, kind: DocumentKind, assignments: SQL, payload: string) {
  const { table, id } = documents[kind];
  const rows = await tx.execute<{ targetId: number; published: boolean }>(sql`WITH payload AS MATERIALIZED (
    SELECT * FROM jsonb_populate_recordset(NULL::${table}, ${payload}::text::jsonb)
  ), eligible AS MATERIALIZED (
    SELECT p.* FROM ${table} d JOIN payload p ON d.${id} = p.${id}
    WHERE d.requested_version = p.source_version AND d.source_version IS DISTINCT FROM p.source_version
    ORDER BY d.${id} FOR UPDATE OF d
  ), published AS (
    UPDATE ${table} d SET
      source_version = p.source_version, dirty_at = NULL,
      schema_version = p.schema_version, search_visible = p.search_visible,
      ${assignments}
    FROM eligible p
    WHERE d.${id} = p.${id} AND d.requested_version = p.source_version
      AND d.source_version IS DISTINCT FROM p.source_version
    RETURNING d.${id}
  )
  SELECT e.${id} AS "targetId", p.${id} IS NOT NULL AS published
  FROM eligible e LEFT JOIN published p ON e.${id} = p.${id}`);
  if (rows.some((row) => !row.published))
    throw new DocumentPublicationCoverageError("Document publication skipped an eligible target");
  return new Set(rows.map(({ targetId }) => targetId));
}

export function serializeDocument(kind: DocumentKind, request: DocumentRebuildRequest, row: object) {
  const { id } = documents[kind];
  return JSON.stringify({ ...row, [id.value]: request.targetId, source_version: request.version });
}
