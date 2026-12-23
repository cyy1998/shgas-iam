import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { publishUserDocument } from "@backend/documents/core/testing";
import { registerRebuilds } from "@backend/documents/core/update";
import { createInternalUserDocumentQuery, USER_DOCUMENT_SCHEMA_VERSION } from "@backend/documents/core/user";
import { createCurrentUserDocumentPostgresReadiness } from "@backend/documents/core/user/worker";
import { seedUser } from "@backend/platform/db/testing/seed";
import { resetUserDocuments } from "../../support/documents-testkit";
import { createPostgresTestHarness } from "../support/postgres-test-harness";

const OBSERVED_AT = new Date("2026-08-22T06:00:00.000Z");

describe("User Document schema 2 PostgreSQL readiness", () => {
  let harness: Awaited<ReturnType<typeof createPostgresTestHarness>>;

  beforeAll(async () => {
    harness = await createPostgresTestHarness();
  });

  beforeEach(async () => {
    await resetUserDocuments(harness);
    await seedUser(harness.db, {
      id: 1,
      subjectIdentifier: "00000000-0000-4000-8000-000000000001",
      username: "user-1",
      name: "User 1",
    });
  });

  afterAll(async () => {
    await harness?.close();
  });

  function verify() {
    return createCurrentUserDocumentPostgresReadiness({
      db: harness.db,
      clock: { nowDate: () => OBSERVED_AT },
      config: { buildBatchSize: 1 },
    }).verify({ batchSize: 1 });
  }

  test("a first request is invisible to search and counts as a placeholder until published", async () => {
    await harness.db.transaction((tx) => registerRebuilds(tx, "user", [1], OBSERVED_AT));
    const query = createInternalUserDocumentQuery(harness.db);
    expect((await query.searchDocuments({}, "internal")).items).toEqual([]);
    expect(await verify()).toMatchObject({
      status: "failed",
      counts: { placeholders: 1, tombstones: 0 },
      failures: [{ code: "unpublished-version", count: 1, samples: ["user:1"] }],
    });
  });

  test("an unpublished request blocks readiness even when the current content still matches", async () => {
    await publishUserDocument(harness.db, 1);
    expect((await verify()).status).toBe("passed");

    await harness.db.transaction((tx) => registerRebuilds(tx, "user", [1], OBSERVED_AT));
    const report = await verify();
    expect(report.status).toBe("failed");
    expect(report.failures).toContainEqual({ code: "unpublished-version", count: 1, samples: ["user:1"] });
  });

  test("readiness requires the deletion tombstone even when the remaining live document is current", async () => {
    await publishUserDocument(harness.db, 1);
    const { id } = await seedUser(harness.db, { id: 2, isDelete: true });
    await publishUserDocument(harness.db, id);

    const withTombstone = await verify();
    expect(withTombstone).toMatchObject({
      status: "passed",
      counts: { deletedUsers: 1, tombstones: 1, verifiedUsers: 2 },
    });

    await harness.sql`DELETE FROM user_document WHERE user_id=${id}`;
    const missing = await verify();
    expect(missing.status).toBe("failed");
    expect(missing.failures).toContainEqual({ code: "document-missing", count: 1, samples: ["user:2"] });
  });

  test("the complete gate shares one read-only snapshot across source, documents and authoritative rebuild", async () => {
    await publishUserDocument(harness.db, 1);
    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const writer = harness.sql.begin(async (tx) => {
      await tx`LOCK TABLE user_document IN ACCESS EXCLUSIVE MODE`;
      locked.resolve();
      await release.promise;
      await tx`UPDATE "user" SET is_delete=true WHERE id=1`;
      await tx`UPDATE user_document SET search_visible=false,requested_version=2,source_version=2,username=NULL,name=NULL,
        mobile=NULL,wx_id=NULL,user_type=NULL,status=NULL,public_employments=NULL,employment_roles=NULL,
        custom_attributes=NULL,responsibility_target_org_attrs=NULL,org_path_codes=NULL,role_keys=NULL WHERE user_id=1`;
    });
    await locked.promise;
    const verifying = verify();
    try {
      const deadline = Date.now() + 5000;
      let waiting = false;
      while (Date.now() < deadline) {
        const locks = await harness.sql`SELECT pid FROM pg_locks
          WHERE relation='user_document'::regclass AND NOT granted`;
        if (locks.length) {
          waiting = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
    } finally {
      release.resolve();
      await writer;
    }
    const during = await verifying;
    const after = await verify();
    expect(during).toMatchObject({ status: "passed", counts: { deletedUsers: 0, tombstones: 0 }, failures: [] });
    expect(after).toMatchObject({ status: "passed", counts: { deletedUsers: 1, tombstones: 1 }, failures: [] });
  }, 10_000);

  test("equal-sized orphan stock cannot hide a missing source document", async () => {
    await publishUserDocument(harness.db, 1);
    await harness.sql`UPDATE user_document SET user_id=999 WHERE user_id=1`;
    const report = await verify();
    expect(report.status).toBe("failed");
    expect(report.counts).toMatchObject({ users: 1, documents: 1, verifiedUsers: 1 });
    expect(report.failures.map(({ code }) => code)).toEqual(
      expect.arrayContaining(["orphan-document", "document-missing"]),
    );
  });

  test("a publication is checked for schema, column drift and missing stock", async () => {
    await publishUserDocument(harness.db, 1);
    expect(await verify()).toMatchObject({
      version: USER_DOCUMENT_SCHEMA_VERSION,
      status: "passed",
      counts: { users: 1, documents: 1, verifiedUsers: 1 },
      failures: [],
    });

    await harness.sql`UPDATE user_document SET schema_version = 3`;
    expect(await verify()).toMatchObject({
      status: "failed",
      failures: [{ code: "document-version-mismatch", count: 1 }],
    });
    await harness.sql`UPDATE user_document SET schema_version = ${USER_DOCUMENT_SCHEMA_VERSION}, role_keys = ARRAY['drift']`;
    expect(await verify()).toMatchObject({ status: "failed", failures: [{ code: "document-invalid", count: 1 }] });
    await harness.sql`DELETE FROM user_document WHERE user_id = 1`;
    const missing = await verify();
    expect(missing.status).toBe("failed");
    expect(missing.failures.map(({ code }) => code)).toEqual(
      expect.arrayContaining(["document-count-mismatch", "document-missing"]),
    );
  });
});
