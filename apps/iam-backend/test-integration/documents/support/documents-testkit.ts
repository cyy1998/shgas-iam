import { afterAll, beforeAll, beforeEach } from "bun:test";
import { userDocumentPublicationValues } from "@backend/documents/core/testing";
import type { DbClient, DbTransaction } from "@backend/platform/db";
import { userDocuments } from "@backend/platform/db/schema/public";
import { createDrizzlePostgresTestHarness, type DrizzlePostgresTestHarness } from "@backend/platform/db/testing";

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

export function seedUserPublications(
  db: DbClient,
  publications: readonly Parameters<typeof userDocumentPublicationValues>[0][],
) {
  return db.insert(userDocuments).values(publications.map(userDocumentPublicationValues));
}

export function readUserPublicationRows(db: DbClient) {
  return db.select().from(userDocuments).orderBy(userDocuments.userId);
}

export function resetOrganizationDocuments({ sql }: DrizzlePostgresTestHarness) {
  return sql`
    DELETE FROM organization_document;
    DELETE FROM organization_closure;
    DELETE FROM organization;
    DELETE FROM custom_attribute_definition;
  `.simple();
}

export function resetUserDocuments({ sql }: DrizzlePostgresTestHarness) {
  return sql`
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
  `.simple();
  return async function restore() {
    await resetOrganizationDocuments(harness);
    await sql`
      INSERT INTO organization SELECT * FROM fixture.organization;
      INSERT INTO organization_closure SELECT * FROM fixture.organization_closure;
      INSERT INTO organization_document SELECT * FROM fixture.organization_document;
    `.simple();
  };
}
