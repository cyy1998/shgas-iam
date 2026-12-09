import type { Database, DbTransaction } from "@backend/platform/db";
import {
  organizationClosures,
  organizationDocumentOutboxEntries,
  organizationDocumentRebuildStates,
  organizationDocuments,
  organizations,
} from "@backend/platform/db/schema/public";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { customAttributeKeyExists } from "../../custom-attributes";
import {
  createDocumentUpdateProcessor,
  type DocumentBuildResult,
  type DocumentRepairOptions,
  type DocumentRepairStageReport,
  type PreparedDocumentPublication,
} from "../../update";
import { organizationDocumentColumns } from "../columns";
import { OrganizationDocumentOutboxSourceSchema } from "../producer/source-changes";
import {
  ORGANIZATION_DOCUMENT_SCHEMA_VERSION,
  type OrganizationDocument,
  parseStoredOrganizationDocument,
} from "../schema";
import {
  type OrganizationDocumentClock,
  type OrganizationDocumentJobProducerPort,
  type OrganizationRebuildJobPayload,
  OrganizationRebuildJobPayloadSchema,
} from "../work.types";
import { backfillOrganizationDocument } from "./backfill";
import {
  createOrganizationDocumentSourceReader,
  OrganizationDocumentSourceIntegrityError,
  readOrganizationDocumentSourceSnapshot,
} from "./builder";

export interface PreparedOrganizationDocumentPublication extends OrganizationRebuildJobPayload {
  readonly processingToken: string;
  readonly document: OrganizationDocument | null;
  readonly rebuiltAt: Date;
}
export interface CreateOrganizationDocumentProcessorInput {
  db: Database;
  jobProducer: OrganizationDocumentJobProducerPort;
  clock?: OrganizationDocumentClock;
  lockTimeoutMs?: number;
}
export type OrganizationDocumentRepairOptions = DocumentRepairOptions;
export type OrganizationDocumentRepairStageReport = DocumentRepairStageReport;

export function createOrganizationDocumentProcessor(input: CreateOrganizationDocumentProcessorInput) {
  type Publication =
    | { document: OrganizationDocument | null }
    | { values: ReturnType<typeof organizationDocumentColumns> };

  function prepareValues(document: OrganizationDocument | null) {
    return organizationDocumentColumns(document === null ? null : parseStoredOrganizationDocument(document));
  }

  async function publishDocuments(tx: DbTransaction, prepared: readonly PreparedDocumentPublication<Publication>[]) {
    if (!prepared.length) return [];
    const rows = prepared
      .map((candidate) => {
        const { document } = candidate;
        const values = "values" in document ? document.values : prepareValues(document.document);
        return {
          organizationId: candidate.targetId,
          sourceVersion: candidate.version,
          schemaVersion: ORGANIZATION_DOCUMENT_SCHEMA_VERSION,
          ...values,
          rebuiltAt: candidate.rebuiltAt,
        };
      })
      .sort((left, right) => left.organizationId - right.organizationId);
    const stored = await tx
      .insert(organizationDocuments)
      .values(rows)
      .onConflictDoUpdate({
        target: organizationDocuments.organizationId,
        set: {
          sourceVersion: sql`excluded.source_version`,
          schemaVersion: sql`excluded.schema_version`,
          code: sql`excluded.code`,
          name: sql`excluded.name`,
          type: sql`excluded.type`,
          level: sql`excluded.level`,
          status: sql`excluded.status`,
          isVirtual: sql`excluded.is_virtual`,
          isEntity: sql`excluded.is_entity`,
          path: sql`excluded.path`,
          customAttributes: sql`excluded.custom_attributes`,
          pathCodes: sql`excluded.path_codes`,
          searchVisible: sql`excluded.search_visible`,
          rebuiltAt: sql`excluded.rebuilt_at`,
        },
        setWhere: sql`${organizationDocuments.sourceVersion} <= excluded.source_version`,
      })
      .returning({ organizationId: organizationDocuments.organizationId });
    return stored.map(({ organizationId }) => organizationId);
  }

  async function lockAndPublishDocuments(
    tx: DbTransaction,
    prepared: readonly PreparedDocumentPublication<Publication>[],
  ) {
    if (!prepared.length) return { eligibleIds: [], publishedIds: [] };
    const ids = prepared.map(({ targetId }) => targetId);
    const payloadRows = prepared.map((candidate) => {
      const { document } = candidate;
      const values = "values" in document ? document.values : prepareValues(document.document);
      return {
        organization_id: candidate.targetId,
        version: candidate.version,
        processing_token: candidate.processingToken,
        schema_version: ORGANIZATION_DOCUMENT_SCHEMA_VERSION,
        rebuilt_at: candidate.rebuiltAt.toISOString(),
        search_visible: values.searchVisible,
        code: values.code,
        name: values.name,
        type: values.type,
        level: values.level,
        status: values.status,
        is_virtual: values.isVirtual,
        is_entity: values.isEntity,
        ...(values.path === null ? {} : { path: values.path }),
        ...(values.customAttributes === null ? {} : { custom_attributes: values.customAttributes }),
        path_codes: values.pathCodes,
      };
    });
    const rows = await tx.execute<{ targetId: number; published: boolean }>(sql`WITH locked AS MATERIALIZED (
      SELECT ${organizationDocumentRebuildStates.organizationId} AS target_id,
        ${organizationDocumentRebuildStates.version},
        ${organizationDocumentRebuildStates.status},
        ${organizationDocumentRebuildStates.processingToken} AS processing_token
      FROM ${organizationDocumentRebuildStates}
      WHERE ${organizationDocumentRebuildStates.organizationId} = ANY(${sql.param(ids)}::integer[])
      ORDER BY ${organizationDocumentRebuildStates.organizationId}
      FOR UPDATE OF ${organizationDocumentRebuildStates}
    ), payload AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(payloadRows)}::text::jsonb) AS v(
        organization_id integer,
        version bigint,
        processing_token uuid,
        schema_version integer,
        rebuilt_at timestamp,
        search_visible boolean,
        code text,
        name text,
        type text,
        level integer,
        status integer,
        is_virtual boolean,
        is_entity boolean,
        path jsonb,
        custom_attributes jsonb,
        path_codes text[]
      )
    ), eligible AS MATERIALIZED (
      SELECT p.*
      FROM payload p
      INNER JOIN locked l
        ON l.target_id = p.organization_id
        AND l.status = 'processing'
        AND l.version = p.version
        AND l.processing_token = p.processing_token
    ), published AS (
      INSERT INTO ${organizationDocuments} (
        organization_id, source_version, schema_version, search_visible, rebuilt_at,
        code, name, type, level, status, is_virtual, is_entity, path, custom_attributes, path_codes
      )
      SELECT
        organization_id, version, schema_version, search_visible, rebuilt_at,
        code, name, type, level, status, is_virtual, is_entity, path, custom_attributes, path_codes
      FROM eligible
      ORDER BY organization_id
      ON CONFLICT (organization_id) DO UPDATE SET
        source_version = excluded.source_version,
        schema_version = excluded.schema_version,
        code = excluded.code,
        name = excluded.name,
        type = excluded.type,
        level = excluded.level,
        status = excluded.status,
        is_virtual = excluded.is_virtual,
        is_entity = excluded.is_entity,
        path = excluded.path,
        custom_attributes = excluded.custom_attributes,
        path_codes = excluded.path_codes,
        search_visible = excluded.search_visible,
        rebuilt_at = excluded.rebuilt_at
      WHERE ${organizationDocuments.sourceVersion} <= excluded.source_version
      RETURNING organization_id
    )
    SELECT e.organization_id AS "targetId", (p.organization_id IS NOT NULL) AS published
    FROM eligible e
    LEFT JOIN published p ON p.organization_id = e.organization_id
    ORDER BY e.organization_id`);
    return {
      eligibleIds: rows.map(({ targetId }) => targetId),
      publishedIds: rows.filter(({ published }) => published).map(({ targetId }) => targetId),
    };
  }
  const processor = createDocumentUpdateProcessor<z.infer<typeof OrganizationDocumentOutboxSourceSchema>, Publication>({
    db: input.db,
    clock: input.clock,
    lockTimeoutMs: input.lockTimeoutMs,
    tables: {
      outbox: organizationDocumentOutboxEntries,
      source: sql<z.infer<typeof OrganizationDocumentOutboxSourceSchema>>`CASE
        WHEN ${organizationDocumentOutboxEntries.attributeCode} IS NOT NULL
          THEN jsonb_build_object('attributeCode', ${organizationDocumentOutboxEntries.attributeCode})
        ELSE jsonb_build_object(
          'organizationId', ${organizationDocumentOutboxEntries.organizationId},
          'scope', ${organizationDocumentOutboxEntries.scope}
        )
      END`,
      rebuildState: organizationDocumentRebuildStates,
      targetId: organizationDocumentRebuildStates.organizationId,
      requestedAt: organizationDocumentRebuildStates.dirtyAt,
      publication: {
        table: organizationDocuments,
        targetId: organizationDocuments.organizationId,
        version: organizationDocuments.sourceVersion,
      },
    },
    parseSource: (source) => OrganizationDocumentOutboxSourceSchema.parse(source),
    async expand(tx, source) {
      if ("attributeCode" in source) {
        const targets = await tx
          .select({ id: organizations.id })
          .from(organizations)
          .where(
            and(
              eq(organizations.isDelete, false),
              customAttributeKeyExists(organizations.customAttributes, source.attributeCode),
            ),
          );
        return targets.map(({ id }) => id);
      }
      const descendants =
        source.scope === "subtree"
          ? await tx
              .select({ id: organizationClosures.descendantId })
              .from(organizationClosures)
              .where(eq(organizationClosures.ancestorId, source.organizationId))
              .orderBy(asc(organizationClosures.descendantId))
          : [];
      return [source.organizationId, ...descendants.map(({ id }) => id)];
    },
    build: async (targetId) => ({ document: await readOrganizationDocumentSourceSnapshot(input.db, targetId) }),
    async buildMany(tx, requests) {
      const reader = createOrganizationDocumentSourceReader(tx);
      const documents = await reader.readDocuments(requests.map(({ targetId }) => targetId));
      return requests.map((request): DocumentBuildResult<Publication> => {
        const result = documents.get(request.targetId);
        if (!result) throw new Error("Organization Document batch read coverage mismatch");
        if (result.status === "failed") return { ...request, status: "failed", error: result.error };
        try {
          return { ...request, status: "built", document: { values: prepareValues(result.document) } };
        } catch (error) {
          if (!(error instanceof OrganizationDocumentSourceIntegrityError) && !(error instanceof z.ZodError))
            throw error;
          return { ...request, status: "failed", error };
        }
      });
    },
    async publish(tx, prepared) {
      const written = await publishDocuments(tx, [prepared]);
      if (written.length !== 1) throw new Error("Organization Document publication is older than stored version");
    },
    publishMany: publishDocuments,
    lockAndPublishMany: lockAndPublishDocuments,
    publicationPayload: (publication) =>
      "values" in publication ? publication.values : prepareValues(publication.document),
    jobProducer: {
      enqueueOutboxEntries: input.jobProducer.enqueueOutboxEntries,
      enqueueRebuilds: async (requests) =>
        await input.jobProducer.enqueueRebuilds(
          requests.map(({ targetId, version }) => ({ organizationId: targetId, version })),
        ),
    },
  });
  async function prepareRebuild(
    raw: OrganizationRebuildJobPayload,
  ): Promise<PreparedOrganizationDocumentPublication | null> {
    const payload = OrganizationRebuildJobPayloadSchema.parse(raw);
    const prepared = await processor.prepareRebuild({ targetId: payload.organizationId, version: payload.version });
    if (!prepared) return null;
    if ("values" in prepared.document) throw new Error("Organization Document single build must return the document");
    return {
      ...payload,
      processingToken: prepared.processingToken,
      document: prepared.document.document,
      rebuiltAt: prepared.rebuiltAt,
    };
  }
  async function publishPrepared(prepared: PreparedOrganizationDocumentPublication) {
    const candidate: PreparedDocumentPublication<Publication> = {
      targetId: prepared.organizationId,
      version: prepared.version,
      processingToken: prepared.processingToken,
      document: { document: prepared.document },
      rebuiltAt: prepared.rebuiltAt,
    };
    const outcome = await processor.publishPreparedBatch([candidate]);
    if (outcome.failed.length)
      throw new AggregateError(
        outcome.failed.map(({ error }) => error),
        "Organization Document publication failed",
      );
    return { status: outcome.published.length ? ("published" as const) : ("stale" as const) };
  }
  async function processRebuildBatch(payloads: readonly OrganizationRebuildJobPayload[], batchSize?: number) {
    const requests = payloads.map((raw) => {
      const { organizationId, version } = OrganizationRebuildJobPayloadSchema.parse(raw);
      return { targetId: organizationId, version };
    });
    const outcome = await processor.processRebuildBatch(requests, { batchSize });
    if (outcome.failures.length) throw new AggregateError(outcome.failures, "Organization Document rebuild failed");
    const { rebuilt, stale, skipped } = outcome;
    return { rebuilt, stale, skipped };
  }

  return {
    processOutbox: processor.processOutbox,
    processRebuildBatch,
    prepareRebuild,
    publishPrepared,
    async processRebuild(payload: OrganizationRebuildJobPayload) {
      const outcome = await processRebuildBatch([payload], 1);
      return {
        status: outcome.rebuilt ? ("published" as const) : outcome.stale ? ("stale" as const) : ("skipped" as const),
      };
    },
    async backfillAllOrganizations(options: { batchSize?: number; signal?: AbortSignal } = {}) {
      return await backfillOrganizationDocument({
        ...input,
        clock: input.clock ?? { nowDate: () => new Date() },
        batchSize: options.batchSize ?? 500,
        signal: options.signal,
      });
    },
    repairFailedOrStale: processor.repairFailedOrStale,
  };
}
export type OrganizationDocumentProcessor = ReturnType<typeof createOrganizationDocumentProcessor>;
export type OrganizationDocumentRepairReport = Awaited<
  ReturnType<OrganizationDocumentProcessor["repairFailedOrStale"]>
>;
