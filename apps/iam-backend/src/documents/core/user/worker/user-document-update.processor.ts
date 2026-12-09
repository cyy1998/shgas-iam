import { randomUUID } from "node:crypto";
import type { Database, DbTransaction } from "@backend/platform/db";
import {
  UserDocumentRebuildReason,
  userDocumentOutboxEntries,
  userDocumentRebuildStates,
  userDocuments,
} from "@backend/platform/db/schema/public";
import { inArray, sql } from "drizzle-orm";
import {
  createDocumentUpdateProcessor,
  type DocumentBuildResult,
  type DocumentRebuildExtraColumn,
  type DocumentRebuildRequest,
  type DocumentRepairOptions,
  type PreparedDocumentPublication,
} from "../../update";
import type { PublishedUserDocument } from "../document";
import {
  type UserDocumentOutboxSource,
  UserDocumentOutboxSourceSchema,
  userDocumentSourceReason,
} from "../invalidation/user-document-source";
import {
  type UserDocumentPublicationValues,
  userDocumentPublicationValues,
} from "../publication/user-document-columns";
import {
  MAX_USER_DOCUMENT_REBUILD_BATCH_SIZE,
  type RebuildUserDocumentJobPayload,
  RebuildUserDocumentJobPayloadSchema,
  type UserDocumentOutboxJobPayload,
} from "../work.types";
import { expandUserDocumentSource } from "./expand-user-document-source";
import { createUserDocumentMaintenanceRepository } from "./user-document-maintenance.repository";
import type { UserDocumentProjectionBundle } from "./user-document-projection";

// Bound target parameters independently of the document builder's batch size.
const SQL_TARGET_BATCH_SIZE = 1_000;

export interface UserDocumentJobProducerPort {
  enqueueOutboxEntries(inputs: UserDocumentOutboxJobPayload[]): Promise<{ enqueued: number; jobIds: string[] }>;
  enqueueRebuildJobs(inputs: RebuildUserDocumentJobPayload[]): Promise<{ enqueued: number; jobIds: string[] }>;
}

export interface UserDocumentUpdateInput<TDocument extends PublishedUserDocument> {
  db: Database;
  projection: UserDocumentProjectionBundle<TDocument>;
  jobProducer: UserDocumentJobProducerPort;
  clock: { nowDate(): Date };
  batchSize: number;
  subjectFactsCache: { invalidate(subjectIdentifier: string): Promise<void> };
}

export function createUserDocumentUpdateProcessor<TDocument extends PublishedUserDocument>(
  input: UserDocumentUpdateInput<TDocument>,
) {
  if (!Number.isSafeInteger(input.batchSize) || input.batchSize < 1)
    throw new RangeError("User Document rebuild requires a positive safe batch size");
  const batchSize = Math.min(input.batchSize, MAX_USER_DOCUMENT_REBUILD_BATCH_SIZE);
  type InMemoryRebuildMetadata = {
    reason: UserDocumentRebuildReason;
    requestedAt: Date;
    requestId?: string;
    traceId?: string;
  };

  function rebuildMetadataFromSource(source: UserDocumentOutboxSource) {
    return {
      reason: source.reason ?? userDocumentSourceReason(source.change.kind),
      requestId: source.requestId,
      traceId: source.traceId,
    };
  }

  function rebuildMetadataColumns(metadata: {
    reason: UserDocumentRebuildReason;
    requestId?: string;
    traceId?: string;
  }): DocumentRebuildExtraColumn[] {
    return [
      { column: userDocumentRebuildStates.reasonCodes, value: sql`${JSON.stringify([metadata.reason])}::text::jsonb` },
      { column: userDocumentRebuildStates.requestId, value: sql`${metadata.requestId ?? null}::varchar` },
      { column: userDocumentRebuildStates.traceId, value: sql`${metadata.traceId ?? null}::varchar` },
    ];
  }

  async function enqueueRebuilds(requests: DocumentRebuildRequest[], metadata?: InMemoryRebuildMetadata) {
    if (!requests.length) return { enqueued: 0 };
    if (metadata) {
      const requestedAt = metadata.requestedAt.toISOString();
      return await input.jobProducer.enqueueRebuildJobs(
        requests.map(({ targetId, version }) => ({
          userId: targetId,
          version,
          reason: metadata.reason,
          requestedAt,
          ...(metadata.requestId ? { requestId: metadata.requestId } : {}),
          ...(metadata.traceId ? { traceId: metadata.traceId } : {}),
        })),
      );
    }
    const rows = new Map<number, typeof userDocumentRebuildStates.$inferSelect>();
    for (let offset = 0; offset < requests.length; offset += SQL_TARGET_BATCH_SIZE) {
      const metadataRows = await input.db
        .select()
        .from(userDocumentRebuildStates)
        .where(
          inArray(
            userDocumentRebuildStates.userId,
            requests.slice(offset, offset + SQL_TARGET_BATCH_SIZE).map(({ targetId }) => targetId),
          ),
        );
      for (const row of metadataRows) rows.set(row.userId, row);
    }
    return await input.jobProducer.enqueueRebuildJobs(
      requests.map(({ targetId, version }) => {
        const row = rows.get(targetId);
        return {
          userId: targetId,
          version,
          reason: row?.reasonCodes[0] ?? UserDocumentRebuildReason.ManualRebuild,
          requestedAt: (row?.dirtyAt ?? input.clock.nowDate()).toISOString(),
          ...(row?.requestId ? { requestId: row.requestId } : {}),
          ...(row?.traceId ? { traceId: row.traceId } : {}),
        };
      }),
    );
  }

  type Publication = { document: TDocument } | { values: UserDocumentPublicationValues };

  async function invalidatePublished(prepared: readonly PreparedDocumentPublication<Publication>[]) {
    await Promise.allSettled(
      prepared.map(({ document }) =>
        input.subjectFactsCache.invalidate(
          "values" in document ? document.values.subjectIdentifier : document.document.subjectIdentifier,
        ),
      ),
    );
  }

  function prepareValues(document: TDocument, request: DocumentRebuildRequest) {
    const profile = input.projection.parseDocumentRow(document);
    if (profile.userId !== request.targetId || profile.sourceVersion !== request.version)
      throw new Error("User Document candidate identity or version mismatch");
    return userDocumentPublicationValues(profile);
  }

  function publicationValues(candidate: PreparedDocumentPublication<Publication>) {
    const { document } = candidate;
    return "values" in document ? document.values : prepareValues(document.document, candidate);
  }

  async function lockAndPublishDocuments(
    tx: DbTransaction,
    prepared: readonly PreparedDocumentPublication<Publication>[],
  ) {
    if (!prepared.length) return { eligibleIds: [], publishedIds: [] };
    const ids = prepared.map(({ targetId }) => targetId);
    const payloadRows = prepared.map((candidate) => {
      const values = publicationValues(candidate);
      return {
        user_id: candidate.targetId,
        version: candidate.version,
        processing_token: candidate.processingToken,
        subject_identifier: values.subjectIdentifier,
        schema_version: values.schemaVersion,
        published_at: values.publishedAt.toISOString(),
        search_visible: values.searchVisible,
        username: values.username,
        name: values.name,
        mobile: values.mobile,
        wx_id: values.wxId,
        user_type: values.userType,
        status: values.status,
        ...(values.customAttributes === null ? {} : { custom_attributes: values.customAttributes }),
        ...(values.publicEmployments === null ? {} : { public_employments: values.publicEmployments }),
        ...(values.employmentRoles === null ? {} : { employment_roles: values.employmentRoles }),
        ...(values.responsibilityTargetOrgAttrs === null
          ? {}
          : { responsibility_target_org_attrs: values.responsibilityTargetOrgAttrs }),
        org_path_codes: values.orgPathCodes,
        role_keys: values.roleKeys,
      };
    });
    const rows = await tx.execute<{ targetId: number; published: boolean }>(sql`WITH locked AS MATERIALIZED (
      SELECT ${userDocumentRebuildStates.userId} AS target_id,
        ${userDocumentRebuildStates.version},
        ${userDocumentRebuildStates.status},
        ${userDocumentRebuildStates.processingToken} AS processing_token
      FROM ${userDocumentRebuildStates}
      WHERE ${userDocumentRebuildStates.userId} = ANY(${sql.param(ids)}::integer[])
      ORDER BY ${userDocumentRebuildStates.userId}
      FOR UPDATE OF ${userDocumentRebuildStates}
    ), payload AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(payloadRows)}::text::jsonb) AS v(
        user_id integer,
        version bigint,
        processing_token uuid,
        subject_identifier uuid,
        schema_version integer,
        published_at timestamp,
        search_visible boolean,
        username text,
        name text,
        mobile text,
        wx_id text,
        user_type text,
        status integer,
        custom_attributes jsonb,
        public_employments jsonb,
        employment_roles jsonb,
        responsibility_target_org_attrs jsonb,
        org_path_codes text[],
        role_keys text[]
      )
    ), eligible AS MATERIALIZED (
      SELECT p.*
      FROM payload p
      INNER JOIN locked l
        ON l.target_id = p.user_id
        AND l.status = 'processing'
        AND l.version = p.version
        AND l.processing_token = p.processing_token
    ), published AS (
      INSERT INTO ${userDocuments} (
        user_id, subject_identifier, schema_version, source_version, published_at, search_visible,
        username, name, mobile, wx_id, user_type, status,
        custom_attributes, public_employments, employment_roles, responsibility_target_org_attrs,
        org_path_codes, role_keys
      )
      SELECT
        user_id, subject_identifier, schema_version, version, published_at, search_visible,
        username, name, mobile, wx_id, user_type, status,
        custom_attributes, public_employments, employment_roles, responsibility_target_org_attrs,
        org_path_codes, role_keys
      FROM eligible
      ORDER BY user_id
      ON CONFLICT (user_id) DO UPDATE SET
        subject_identifier = excluded.subject_identifier,
        schema_version = excluded.schema_version,
        source_version = excluded.source_version,
        published_at = excluded.published_at,
        search_visible = excluded.search_visible,
        username = excluded.username,
        name = excluded.name,
        mobile = excluded.mobile,
        wx_id = excluded.wx_id,
        user_type = excluded.user_type,
        status = excluded.status,
        custom_attributes = excluded.custom_attributes,
        public_employments = excluded.public_employments,
        employment_roles = excluded.employment_roles,
        responsibility_target_org_attrs = excluded.responsibility_target_org_attrs,
        org_path_codes = excluded.org_path_codes,
        role_keys = excluded.role_keys,
        update_time = excluded.published_at
      WHERE ${userDocuments.sourceVersion} <= excluded.source_version
      RETURNING user_id
    )
    SELECT e.user_id AS "targetId", (p.user_id IS NOT NULL) AS published
    FROM eligible e
    LEFT JOIN published p ON p.user_id = e.user_id
    ORDER BY e.user_id`);
    return {
      eligibleIds: rows.map(({ targetId }) => targetId),
      publishedIds: rows.filter(({ published }) => published).map(({ targetId }) => targetId),
    };
  }

  const processor = createDocumentUpdateProcessor<UserDocumentOutboxSource, Publication>({
    db: input.db,
    clock: input.clock,
    tables: {
      outbox: userDocumentOutboxEntries,
      source: sql<UserDocumentOutboxSource>`${userDocumentOutboxEntries.source}`,
      rebuildState: userDocumentRebuildStates,
      targetId: userDocumentRebuildStates.userId,
      requestedAt: userDocumentRebuildStates.dirtyAt,
      publication: {
        table: userDocuments,
        targetId: userDocuments.userId,
        version: userDocuments.sourceVersion,
      },
    },
    parseSource: (source) => UserDocumentOutboxSourceSchema.parse(source),
    expand: async (tx, source, observedAt) => await expandUserDocumentSource(tx, source.change, observedAt),
    registerExtraColumns: (source) => rebuildMetadataColumns(rebuildMetadataFromSource(source)),
    async build(userId, version) {
      const observedAt = input.clock.nowDate();
      return await input.db.transaction(
        async (tx) => {
          const built = await input.projection
            .createBuilder({ db: tx, clock: { nowDate: () => observedAt }, batchSize: input.batchSize })
            .buildOne({ userId, sourceVersion: version });
          if (built === null) throw new Error("User Document source is missing");
          return { document: built };
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
      );
    },
    async buildMany(tx, requests, observedAt) {
      const results = await input.projection
        .createBuilder({ db: tx, clock: { nowDate: () => observedAt }, batchSize })
        .buildManyResults(requests.map(({ targetId, version }) => ({ userId: targetId, sourceVersion: version })));
      return results.map((result): DocumentBuildResult<Publication> => {
        const identity = { targetId: result.userId, version: result.sourceVersion };
        if (result.status === "failed") return { ...identity, status: "failed", error: result.error };
        if (result.status !== "built") throw new Error("User Document batch result status is invalid");
        try {
          const values = prepareValues(result.document, identity);
          return { ...identity, status: "built", document: { values } };
        } catch (error) {
          return { ...identity, status: "failed", error };
        }
      });
    },
    async publish(tx, prepared) {
      const values = publicationValues(prepared);
      const written = await input.projection.createRowRepository(tx).upsertPreparedValues([values]);
      if (written.length !== 1) throw new Error("User Document publication is older than stored version");
    },
    publicationPayload: (publication) =>
      "values" in publication ? publication.values : userDocumentPublicationValues(publication.document),
    async publishMany(tx, prepared) {
      const values = prepared.map(publicationValues);
      return await input.projection.createRowRepository(tx).upsertPreparedValues(values);
    },
    lockAndPublishMany: lockAndPublishDocuments,
    jobProducer: {
      enqueueOutboxEntries: input.jobProducer.enqueueOutboxEntries,
      enqueueRebuilds: async (requests, context) =>
        await enqueueRebuilds(
          requests,
          context ? { ...rebuildMetadataFromSource(context.source), requestedAt: context.observedAt } : undefined,
        ),
    },
  });

  async function processBatch(payloads: RebuildUserDocumentJobPayload[]) {
    if (!payloads.length || payloads.length > MAX_USER_DOCUMENT_REBUILD_BATCH_SIZE)
      throw new RangeError("User Document batch requires a bounded non-empty request list");
    // Validate every request before acquiring any ownership.
    const requests = payloads.map((payload) => {
      const parsed = RebuildUserDocumentJobPayloadSchema.parse(payload);
      return { targetId: parsed.userId, version: parsed.version };
    });
    const report = await processor.processRebuildBatch(requests, { batchSize, onPublished: invalidatePublished });
    if (report.failures.length) throw new AggregateError(report.failures, "User Document batch rebuild failed");
    return {
      status: "rebuilt" as const,
      requested: report.requested,
      rebuilt: report.rebuilt,
      skipped: report.skipped,
      stale: report.stale,
    };
  }

  return {
    processOutbox: processor.processOutbox,
    async prepareRebuild(request: DocumentRebuildRequest): Promise<PreparedDocumentPublication<TDocument> | null> {
      const prepared = await processor.prepareRebuild(request);
      if (!prepared) return null;
      if ("values" in prepared.document) throw new Error("User Document single build must return the document");
      return { ...prepared, document: prepared.document.document };
    },
    async publishPrepared(prepared: PreparedDocumentPublication<TDocument>) {
      const report = await processor.publishPreparedBatch([{ ...prepared, document: { document: prepared.document } }]);
      await invalidatePublished(report.published);
      if (report.failed.length)
        throw new AggregateError(
          report.failed.map(({ error }) => error),
          "User Document publication failed",
        );
      return { status: report.published.length ? ("published" as const) : ("stale" as const) };
    },
    processBatch,
    async backfillAllUsers(options: { batchSize?: number; signal?: AbortSignal } = {}) {
      const batchSize = options.batchSize ?? input.batchSize;
      if (!Number.isSafeInteger(batchSize) || batchSize < 1)
        throw new RangeError("User Document backfill requires a positive safe batch size");
      const source = createUserDocumentMaintenanceRepository(input.db);
      let afterUserId: number | undefined;
      let enqueued = 0;
      let registered = 0;
      while (true) {
        options.signal?.throwIfAborted();
        const ids = await source.scanUserIds({ afterUserId, limit: batchSize });
        if (!ids.length) break;
        const reason = UserDocumentRebuildReason.Backfill;
        const { requests, observedAt } = await input.db.transaction(async (tx) => {
          const observedAt = input.clock.nowDate();
          const requests = await processor.registerRebuilds(tx, ids, observedAt, rebuildMetadataColumns({ reason }));
          // A backfill already knows the targets. Commit their versions and
          // completed expansion receipts together before waking the worker.
          for (let offset = 0; offset < requests.length; offset += SQL_TARGET_BATCH_SIZE) {
            await tx.insert(userDocumentOutboxEntries).values(
              requests.slice(offset, offset + SQL_TARGET_BATCH_SIZE).map((request) => ({
                id: randomUUID(),
                source: { change: { kind: "user", userId: request.targetId }, reason },
                status: "processed" as const,
                rebuildRequests: [request],
                createdAt: observedAt,
                processedAt: observedAt,
                updatedAt: observedAt,
              })),
            );
          }
          options.signal?.throwIfAborted();
          return { requests, observedAt };
        });
        registered += requests.length;
        options.signal?.throwIfAborted();
        enqueued += (await enqueueRebuilds(requests, { reason, requestedAt: observedAt })).enqueued;
        afterUserId = ids.at(-1);
        if (ids.length < batchSize) break;
      }
      return { registered, enqueued };
    },
    async process(payload: RebuildUserDocumentJobPayload) {
      const result = await processBatch([payload]);
      const status: "rebuilt" | "stale" | "skipped" = result.rebuilt ? "rebuilt" : result.stale ? "stale" : "skipped";
      return {
        status,
        userId: payload.userId,
        version: payload.version,
      };
    },
    repairFailedOrStale: (options: DocumentRepairOptions) => processor.repairFailedOrStale(options),
  };
}
