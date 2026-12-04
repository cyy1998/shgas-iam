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
      const results: DocumentBuildResult<Publication>[] = [];
      for (const request of requests) {
        try {
          const document = await reader.readDocument(request.targetId);
          results.push({ ...request, status: "built", document: { values: prepareValues(document) } });
        } catch (error) {
          if (!(error instanceof OrganizationDocumentSourceIntegrityError) && !(error instanceof z.ZodError))
            throw error;
          results.push({ ...request, status: "failed", error });
        }
      }
      return results;
    },
    async publish(tx, prepared) {
      const written = await publishDocuments(tx, [prepared]);
      if (written.length !== 1) throw new Error("Organization Document publication is older than stored version");
    },
    publishMany: publishDocuments,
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
