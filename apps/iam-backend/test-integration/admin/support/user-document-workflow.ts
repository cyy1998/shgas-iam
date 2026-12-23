import { beforeEach, expect } from "bun:test";
import { createInternalUserDocumentQuery } from "@backend/documents/core/user/query";
import { createDocumentFactsReader } from "@backend/documents/core/user/subject-facts";
import { type DocumentQueue, documentQueues } from "@backend/documents/jobs";
import type { Database } from "@backend/platform/db";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import { captureRejection } from "@iam/test-support/assertions";
import { drainDocuments, getDocumentQueue, resetDocumentQueue } from "../../support/document-queue";

export function useDocumentQueue(harness: () => { db: Database }) {
  let boss: DocumentQueue;
  beforeEach(async () => {
    const { db } = harness();
    boss = await getDocumentQueue(db);
    await resetDocumentQueue(db);
  });
  return () => boss;
}

export async function expectUserRebuild(db: Database, userId: number) {
  const row = await db.query.userDocuments.findFirst({ where: { userId } });
  expect(row?.dirtyAt).toBeInstanceOf(Date);
  const boss = await getDocumentQueue(db);
  const jobs = await boss.findJobs(documentQueues.user.rebuild, { queued: true });
  expect(jobs).toContainEqual(
    expect.objectContaining({
      data: expect.objectContaining({ targetId: userId, version: row?.requestedVersion }),
    }),
  );
}

export async function rejectDocumentJobs(db: Database, command: () => Promise<unknown>) {
  await db.$client`ALTER TABLE pgboss.job ADD CONSTRAINT reject_test_job CHECK (false) NOT VALID`;
  try {
    expect(extractPostgresError(await captureRejection(command()))).toEqual({
      code: "23514",
      constraint: "reject_test_job",
    });
  } finally {
    await db.$client`ALTER TABLE pgboss.job DROP CONSTRAINT reject_test_job`;
  }
}

export function createUserDocumentPublicationFixture(db: Database) {
  const facts = createDocumentFactsReader({ db, cache: { read: async () => null, write: async () => {} } });
  const query = createInternalUserDocumentQuery(db);
  return {
    facts,
    async publishPending() {
      return (await drainDocuments(db, "user")).user;
    },
    async get(username: string) {
      const { items } = await query.searchDocuments(
        {
          filter: { field: "username", op: "eq", value: username },
          select: ["subjectIdentifier", "customAttributes", "employments"],
        },
        "directory",
      );
      const [item] = items;
      if (items.length !== 1 || !item) throw new Error(`Expected one User Document for ${username}`);
      return item;
    },
  };
}
