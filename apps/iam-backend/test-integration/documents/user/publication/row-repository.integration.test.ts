import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { organization, publication } from "@backend/documents/core/user/__tests__/document-fixture";
import type { PublishedUserDocument } from "@backend/documents/core/user/document";
import { createUserDocumentRowRepository } from "@backend/documents/core/user/publication/user-document-row.repository";
import { OrganizationResponsibilityTypeCode } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { resetUserDocuments } from "../../support/documents-testkit";
import { createPostgresTestHarness, type PostgresTestHarness } from "../support/postgres-test-harness";

let harness: PostgresTestHarness;
beforeAll(async () => {
  harness = await createPostgresTestHarness();
});
beforeEach(async () => {
  await resetUserDocuments(harness);
});
afterAll(async () => {
  await harness?.close();
});

function tombstone(userId: number, sourceVersion: string): PublishedUserDocument {
  return {
    userId,
    sourceVersion,
    subjectIdentifier: `10000000-0000-4000-8000-${String(userId).padStart(12, "0")}`,
    schemaVersion: 2,
    publishedAt: new Date("2026-11-02T00:00:00Z"),
    document: null,
  };
}

test("bulk upsert reports only inserted or monotonic publications with exact bigint versions", async () => {
  const repository = createUserDocumentRowRepository(harness.db);
  await repository.upsert(tombstone(1, "9007199254740993"));
  await repository.upsert(tombstone(2, "2"));
  const ids = await repository.upsertMany([tombstone(3, "1"), tombstone(1, "9007199254740992"), tombstone(2, "2")]);
  const documents = await harness.sql`SELECT user_id,source_version,search_visible FROM user_document ORDER BY user_id`;
  expect(ids.toSorted((left, right) => left - right)).toEqual([2, 3]);
  expect([...documents]).toEqual([
    { user_id: 1, source_version: "9007199254740993", search_visible: false },
    { user_id: 2, source_version: "2", search_visible: false },
    { user_id: 3, source_version: "1", search_visible: false },
  ]);
});

test("bulk validation rejects conflicting targets before writing any document", async () => {
  const repository = createUserDocumentRowRepository(harness.db);
  const failure = await captureRejection(repository.upsertMany([tombstone(1, "1"), tombstone(1, "2")]));
  const documents = await harness.sql`SELECT user_id FROM user_document`;
  expect(failure).toBeInstanceOf(Error);
  expect([...documents]).toEqual([]);
});

test("bulk publication clears every live column when the same row becomes a tombstone", async () => {
  const repository = createUserDocumentRowRepository(harness.db);
  const live = publication(1, "1");
  live.document.customAttributes = { remote: false, floor: 0, sites: [] };
  live.document.employments = [
    {
      isPrimary: true,
      organization: organization("source"),
      position: { code: "position", name: "Position" },
      responsibilities: [
        {
          type: { code: OrganizationResponsibilityTypeCode.Head, name: "负责人" },
          targetOrganization: { ...organization("target"), customAttributes: { floor: 0 } },
        },
      ],
      clientRoles: { "c:client": ["reader"] },
      globalRoles: ["global:auditor"],
    },
  ];
  const inserted = await repository.upsert(live);
  expect(inserted).toBe(true);
  const deleted = await repository.upsertMany([{ ...live, sourceVersion: "2", document: null }]);
  expect(deleted).toEqual([1]);
  const [row] = await harness.sql`SELECT search_visible, username, name, mobile, wx_id, user_type, status,
    custom_attributes, public_employments, employment_roles, responsibility_target_org_attrs, org_path_codes, role_keys
    FROM user_document WHERE user_id=1`;
  expect(row).toEqual({
    search_visible: false,
    username: null,
    name: null,
    mobile: null,
    wx_id: null,
    user_type: null,
    status: null,
    custom_attributes: null,
    public_employments: null,
    employment_roles: null,
    responsibility_target_org_attrs: null,
    org_path_codes: null,
    role_keys: null,
  });
});
