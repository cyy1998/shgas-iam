import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { USER_DOCUMENT_SCHEMA_VERSION } from "@backend/documents/core/user";
import {
  createCurrentUserDocumentPostgresReadiness,
  createCurrentUserDocumentProjectionBundle,
} from "@backend/documents/core/user/worker";
import { seedUser } from "@backend/platform/db/testing/seed";
import { publishReadyUser, resetUserDocuments, seedPublishedUser } from "../../support/documents-testkit";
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

  test("a complete ordinary publication passes independently of the backfill reason marker", async () => {
    await publishReadyUser(harness.db, 1, OBSERVED_AT);

    const report = await verify();
    expect(report.status).toBe("passed");
    expect(report.failures).toEqual([]);
    await harness.sql`INSERT INTO user_document_outbox (id,source,status,processed_at,rebuild_requests)
      VALUES ('00000000-0000-4000-8000-000000000101',
        '{"change":{"kind":"user","userId":1}}','processed',NOW(),'[]')`;
    const invalidReceipt = await verify();
    expect(invalidReceipt.status).toBe("failed");
    expect(invalidReceipt.failures).toContainEqual(outboxFailure("invalid-outbox-receipt"));
    await harness.sql`UPDATE user_document_outbox SET rebuild_requests='[{"targetId":1,"version":"1"}]'`;
    await harness.sql`UPDATE user_document SET source_version=2`;
    await harness.sql`UPDATE user_document_rebuild_state SET version=2,post_publication_version=2`;
    await harness.sql`INSERT INTO user_document_outbox (id,source,status,processed_at,rebuild_requests)
      VALUES ('00000000-0000-4000-8000-000000000102',
        '{"change":{"kind":"role","roleId":999}}','processed',NOW(),'[]')`;
    const historical = await verify();
    expect(historical.status).toBe("passed");
    const statuses = ["pending", "failed", "processing"] as const;
    const blockingIds = statuses.map((_, index) => `00000000-0000-4000-8000-00000000011${index}`);
    await harness.sql`INSERT INTO user_document_outbox
      (id,source,status,processing_token,processing_started_at)
      SELECT id, '{"change":{"kind":"user","userId":1}}', status,
        CASE WHEN status = 'processing' THEN gen_random_uuid() END,
        CASE WHEN status = 'processing' THEN NOW() END
      FROM unnest(${blockingIds}::uuid[], ${statuses}::text[]) AS work(id,status)`;
    const incomplete = await verify();
    expect(incomplete.failures).toContainEqual({
      code: "unprocessed-outbox",
      count: statuses.length,
      samples: blockingIds.map((id) => `outbox:${id}`),
    });
    await harness.sql`DELETE FROM user_document_outbox WHERE id = ANY(${blockingIds}::uuid[])`;
    await harness.sql`UPDATE user_document_outbox SET rebuild_requests='[{"targetId":1,"version":"3"}]'
      WHERE id='00000000-0000-4000-8000-000000000101'`;
    const unfulfilled = await verify();
    expect(unfulfilled.failures).toContainEqual(outboxFailure("unfulfilled-outbox"));
    await harness.sql`UPDATE user_document_outbox SET rebuild_requests='[{"targetId":1,"version":"1"}]'
      WHERE id='00000000-0000-4000-8000-000000000101'`;
    await harness.sql`UPDATE user_document_rebuild_state SET processed_at=NULL,post_publication_completed_at=NULL`;
    const damagedReceipts = await verify();
    expect(damagedReceipts.failures).toEqual(
      expect.arrayContaining([
        { code: "invalid-rebuild-receipt", count: 1, samples: ["user:1"] },
        { code: "invalid-post-publication-receipt", count: 1, samples: ["user:1"] },
      ]),
    );
  });

  test("each durable stage independently blocks readiness for an otherwise current publication", async () => {
    await publishReadyUser(harness.db, 1, OBSERVED_AT);

    await harness.sql`INSERT INTO user_document_outbox (id, source) VALUES
      ('00000000-0000-4000-8000-000000000101', '{"change":{"kind":"user","userId":1}}')`;
    expect(await verify()).toMatchObject({
      status: "failed",
      failures: [{ code: "unprocessed-outbox", count: 1 }],
    });
    await harness.sql`UPDATE user_document_outbox SET status='processed', processed_at=NOW(),
      rebuild_requests='[{"targetId":1,"version":"1"}]'`;

    await harness.sql`UPDATE user_document_rebuild_state SET status='failed'`;
    const rebuild = await verify();
    expect(rebuild.status).toBe("failed");
    expect(rebuild.failures.map(({ code }) => code).sort()).toEqual([
      "document-not-current",
      "unprocessed-rebuild-state",
    ]);
    await harness.sql`UPDATE user_document_rebuild_state SET status='processed', post_publication_status='pending',
      post_publication_completed_at=NULL`;

    expect(await verify()).toMatchObject({
      status: "failed",
      failures: [
        { code: "post-publication-incomplete", count: 1, samples: ["user:1"] },
        { code: "document-post-publication-incomplete", count: 1, samples: ["user:1"] },
      ],
    });
  });

  test("readiness requires the deletion tombstone even when the remaining live document is current", async () => {
    await publishReadyUser(harness.db, 1, OBSERVED_AT);
    const { id } = await seedPublishedUser(harness.db, { id: 2, isDelete: true }, OBSERVED_AT);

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

  test("the complete gate shares one read-only snapshot across source, documents, work and authoritative rebuild", async () => {
    await publishReadyUser(harness.db, 1, OBSERVED_AT);
    await harness.sql`INSERT INTO user_document_outbox (id,source,status,processed_at,rebuild_requests)
      VALUES ('00000000-0000-4000-8000-000000000101',
      '{"change":{"kind":"user","userId":1}}','processed',NOW(),'[{"targetId":1,"version":"1"}]')`;

    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const writer = harness.sql.begin(async (tx) => {
      await tx`LOCK TABLE user_document_rebuild_state IN ACCESS EXCLUSIVE MODE`;
      locked.resolve();
      await release.promise;
      await tx`UPDATE "user" SET is_delete=true WHERE id=1`;
      await tx`UPDATE user_document SET search_visible=false,source_version=2,username=NULL,name=NULL,
        mobile=NULL,wx_id=NULL,user_type=NULL,status=NULL,public_employments=NULL,employment_roles=NULL,
        custom_attributes=NULL,responsibility_target_org_attrs=NULL,org_path_codes=NULL,role_keys=NULL WHERE user_id=1`;
      await tx`UPDATE user_document_rebuild_state SET version=2,post_publication_version=2 WHERE user_id=1`;
      await tx`UPDATE user_document_outbox SET rebuild_requests='[{"targetId":1,"version":"2"}]'`;
    });
    await locked.promise;
    const verifying = verify();
    try {
      const deadline = Date.now() + 5000;
      let waiting = false;
      while (Date.now() < deadline) {
        const locks = await harness.sql`SELECT pid FROM pg_locks
          WHERE relation='user_document_rebuild_state'::regclass AND NOT granted`;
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

  test("equal-sized orphan stock cannot hide a missing source document or rebuild state", async () => {
    const projection = createCurrentUserDocumentProjectionBundle();
    const candidate = await projection
      .createBuilder({ db: harness.db, clock: { nowDate: () => OBSERVED_AT }, batchSize: 1 })
      .buildOne({ userId: 1, sourceVersion: "1" });
    if (!candidate) throw new Error("Fixture user was not built");
    await projection.createRowRepository(harness.db).upsert({ ...candidate, userId: 999 });
    await harness.sql`INSERT INTO user_document_rebuild_state
      (user_id,version,status,processed_at,post_publication_version,post_publication_status,post_publication_completed_at)
      VALUES (999,1,'processed',NOW(),1,'processed',NOW())`;
    await harness.sql`INSERT INTO user_document_outbox (id,source,status,processed_at,rebuild_requests)
      VALUES ('00000000-0000-4000-8000-000000000101',
        '{"change":{"kind":"user","userId":999}}','processed',NOW(),'[{"targetId":999,"version":"1"}]')`;

    const report = await verify();
    expect(report.status).toBe("failed");
    expect(report.counts).toMatchObject({ users: 1, documents: 1, verifiedUsers: 1, rebuildStates: 1, outbox: 1 });
    expect(report.failures.map(({ code }) => code)).toEqual(
      expect.arrayContaining([
        "orphan-document",
        "orphan-rebuild-state",
        "orphan-outbox",
        "missing-rebuild-state",
        "document-missing",
      ]),
    );
  });

  test("a backfill publication is checked for schema, column drift and missing stock", async () => {
    await publishReadyUser(harness.db, 1, OBSERVED_AT);
    await harness.sql`UPDATE user_document_rebuild_state SET reason_codes='["backfill"]'`;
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

function outboxFailure(code: string) {
  return { code, count: 1, samples: ["outbox:00000000-0000-4000-8000-000000000101"] };
}
