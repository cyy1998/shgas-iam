import { afterAll, beforeAll, beforeEach } from "bun:test";
import { randomUUID } from "node:crypto";
import type {
  OrganizationOutboxJobPayload,
  OrganizationRebuildJobPayload,
} from "@backend/documents/core/organization/producer";
import {
  type CreateOrganizationDocumentProcessorInput,
  createOrganizationDocumentProcessor,
} from "@backend/documents/core/organization/worker";
import { publishUserDocument, userDocumentPublicationValues } from "@backend/documents/core/testing";
import type { DbClient, DbTransaction } from "@backend/platform/db";
import {
  UserDocumentWorkStatus,
  userDocumentOutboxEntries,
  userDocumentRebuildStates,
  userDocuments,
} from "@backend/platform/db/schema/public";
import { createDrizzlePostgresTestHarness, type DrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedUser } from "@backend/platform/db/testing/seed";

export function useDocumentsPostgres(hooks: {
  prepare?: (harness: DrizzlePostgresTestHarness) => Promise<void>;
  reset: (harness: DrizzlePostgresTestHarness) => Promise<unknown>;
}) {
  let harness: DrizzlePostgresTestHarness;
  beforeAll(async () => {
    harness = await createDrizzlePostgresTestHarness({ client: { max: 6, onnotice() {} } });
    await hooks.prepare?.(harness);
  });
  beforeEach(async () => {
    await hooks.reset(harness);
  });
  afterAll(async () => {
    await harness?.close();
  });
  return {
    get db() {
      return harness.db;
    },
    get sql() {
      return harness.sql;
    },
  };
}

export async function seedUserOutbox(db: DbClient, values: Omit<typeof userDocumentOutboxEntries.$inferInsert, "id">) {
  const id = randomUUID();
  await db.insert(userDocumentOutboxEntries).values({ ...values, id });
  return id;
}

export function seedUserPublications(
  db: DbClient,
  publications: readonly Parameters<typeof userDocumentPublicationValues>[0][],
) {
  return db.insert(userDocuments).values(publications.map(userDocumentPublicationValues));
}

type ProcessedRebuild = Omit<typeof userDocumentRebuildStates.$inferInsert, "status" | "processedAt"> & {
  processedAt: Date;
};

export function seedProcessedUserRebuilds(db: DbClient, rows: readonly ProcessedRebuild[]) {
  return db
    .insert(userDocumentRebuildStates)
    .values(rows.map((row) => ({ ...row, status: UserDocumentWorkStatus.Processed })));
}

export function readUserPublicationRows(db: DbClient) {
  return db.select().from(userDocuments).orderBy(userDocuments.userId);
}

export function readUserRebuildStates(db: DbClient) {
  return db.select().from(userDocumentRebuildStates).orderBy(userDocumentRebuildStates.userId);
}

export async function seedPublishedUser(db: DbClient, values: Parameters<typeof seedUser>[1], observedAt: Date) {
  const user = await seedUser(db, values);
  await publishReadyUser(db, user.id, observedAt);
  return user;
}

export async function publishReadyUser(db: DbClient, userId: number, observedAt: Date) {
  const publication = await publishUserDocument(db, userId);
  await seedProcessedUserRebuilds(db, [
    {
      userId,
      processedAt: observedAt,
      postPublicationVersion: "1",
      postPublicationStatus: "processed",
      postPublicationCompletedAt: observedAt,
    },
  ]);
  return publication;
}

export function createOrganizationDocumentTestRuntime(
  db: CreateOrganizationDocumentProcessorInput["db"],
  lockTimeoutMs?: number,
) {
  const sourceJobs: OrganizationOutboxJobPayload[] = [];
  const rebuildJobs: OrganizationRebuildJobPayload[] = [];
  const jobProducer = {
    async enqueueOutboxEntries(payloads: readonly OrganizationOutboxJobPayload[]) {
      sourceJobs.push(...payloads);
      return { enqueued: payloads.length };
    },
    async enqueueRebuilds(payloads: readonly OrganizationRebuildJobPayload[]) {
      rebuildJobs.push(...payloads);
      return { enqueued: payloads.length };
    },
  };
  const processor = createOrganizationDocumentProcessor({ db, lockTimeoutMs, jobProducer });

  async function drain() {
    for (const payload of sourceJobs.splice(0)) await processor.processOutbox(payload);
    for (const payload of rebuildJobs.splice(0)) await processor.processRebuild(payload);
  }
  return { processor, sourceJobs, rebuildJobs, drain, jobProducer };
}

export function resetOrganizationDocuments({ sql }: DrizzlePostgresTestHarness) {
  return sql`
    DELETE FROM organization_document_outbox;
    DELETE FROM organization_document_rebuild_state;
    DELETE FROM organization_document;
    DELETE FROM organization_closure;
    DELETE FROM organization;
    DELETE FROM custom_attribute_definition;
  `.simple();
}

export function resetUserDocuments({ sql }: DrizzlePostgresTestHarness) {
  return sql`
    DELETE FROM user_document_outbox;
    DELETE FROM user_document_rebuild_state;
    DELETE FROM user_document;
    DELETE FROM role_inclusion;
    DELETE FROM role_assignment;
    DELETE FROM role;
    DELETE FROM client;
    DELETE FROM organization_responsibility_assignment;
    DELETE FROM employment;
    DELETE FROM position;
    DELETE FROM organization_closure;
    DELETE FROM organization;
    DELETE FROM custom_attribute_definition;
    DELETE FROM "user";
  `.simple();
}

export async function runInRollback(db: DbClient, work: (tx: DbTransaction) => Promise<void>) {
  const rollback = new Error("rollback test fixture");
  try {
    await db.transaction(async (tx) => {
      await work(tx);
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

export async function snapshotOrganizationDocuments(harness: DrizzlePostgresTestHarness) {
  const { sql } = harness;
  await sql`
    CREATE SCHEMA fixture;
    CREATE TABLE fixture.organization AS TABLE organization;
    CREATE TABLE fixture.organization_closure AS TABLE organization_closure;
    CREATE TABLE fixture.organization_document AS TABLE organization_document;
    CREATE TABLE fixture.organization_document_outbox AS TABLE organization_document_outbox;
    CREATE TABLE fixture.organization_document_rebuild_state AS TABLE organization_document_rebuild_state;
  `.simple();
  return async function restore() {
    await resetOrganizationDocuments(harness);
    await sql`
      INSERT INTO organization SELECT * FROM fixture.organization;
      INSERT INTO organization_closure SELECT * FROM fixture.organization_closure;
      INSERT INTO organization_document SELECT * FROM fixture.organization_document;
      INSERT INTO organization_document_outbox SELECT * FROM fixture.organization_document_outbox;
      INSERT INTO organization_document_rebuild_state SELECT * FROM fixture.organization_document_rebuild_state;
    `.simple();
  };
}
