import { describe, expect, test } from "bun:test";
import { getTableConfig } from "drizzle-orm/pg-core";
import { selectOrganizationDocumentSchema } from "../organization-document";
import {
  insertUserDocumentSchema,
  selectUserDocumentSchema,
  updateUserDocumentSchema,
  userDocuments,
} from "../user-documents";

describe("canonical User Document storage", () => {
  test("keeps one row with independently readable scalars and payloads", () => {
    const config = getTableConfig(userDocuments);
    const columns = Object.fromEntries(config.columns.map((column) => [column.name, column]));
    expect(Object.keys(columns)).toEqual([
      "user_id",
      "subject_identifier",
      "requested_version",
      "dirty_at",
      "schema_version",
      "source_version",
      "published_at",
      "search_visible",
      "username",
      "name",
      "mobile",
      "wx_id",
      "user_type",
      "status",
      "custom_attributes",
      "public_employments",
      "employment_roles",
      "responsibility_target_org_attrs",
      "org_path_codes",
      "role_keys",
      "create_time",
      "update_time",
    ]);
    expect(columns.user_id).toMatchObject({ primary: true });
    expect(columns.subject_identifier).toMatchObject({ notNull: false });
    expect(columns.requested_version).toMatchObject({ columnType: "PgBigIntString", notNull: true, hasDefault: false });
    expect(columns.source_version).toMatchObject({ columnType: "PgBigIntString", notNull: false });
    expect(columns.public_employments).toMatchObject({ columnType: "PgJsonb", notNull: false });
    expect(config.checks.map((check) => check.name).sort()).toEqual([
      "user_document_custom_attributes_check",
      "user_document_dirty_at_check",
      "user_document_publication_check",
      "user_document_requested_version_check",
      "user_document_responsibility_target_org_attrs_check",
      "user_document_source_version_positive_check",
      "user_document_v2_visibility_check",
    ]);
    const indexes = Object.fromEntries(config.indexes.map((index) => [index.config.name, index.config]));
    expect(indexes.user_document_subject_identifier_idx).toMatchObject({ unique: true, method: "btree" });
    expect(indexes.user_document_public_employments_gin_idx).toMatchObject({ method: "gin" });
  });

  test("preserves string and length validation on byte-ordered document schemas", () => {
    const baseUserRow = {
      userId: 1,
      subjectIdentifier: "00000000-0000-4000-8000-000000000001",
      schemaVersion: 2,
      sourceVersion: "1",
      requestedVersion: "1",
      dirtyAt: null,
      publishedAt: new Date("2026-12-01T00:00:00.000Z"),
      searchVisible: false,
      username: null,
      name: null,
      mobile: null,
      wxId: null,
      userType: null,
      status: null,
      customAttributes: null,
      publicEmployments: null,
      employmentRoles: null,
      responsibilityTargetOrgAttrs: null,
      orgPathCodes: null,
      roleKeys: null,
    };
    const now = new Date("2026-12-01T00:00:00.000Z");
    expect(selectUserDocumentSchema.safeParse({ ...baseUserRow, createTime: now, updateTime: now }).success).toBe(true);
    expect(insertUserDocumentSchema.safeParse(baseUserRow).success).toBe(true);
    expect(updateUserDocumentSchema.safeParse({}).success).toBe(true);
    expect(
      selectUserDocumentSchema.safeParse({ ...baseUserRow, username: 123, createTime: now, updateTime: now }).success,
    ).toBe(false);
    expect(insertUserDocumentSchema.safeParse({ ...baseUserRow, username: "a".repeat(65) }).success).toBe(false);
    expect(updateUserDocumentSchema.safeParse({ mobile: "1".repeat(21) }).success).toBe(false);

    const baseOrgRow = {
      organizationId: 1,
      schemaVersion: 2,
      sourceVersion: "1",
      requestedVersion: "1",
      dirtyAt: null,
      searchVisible: false,
      rebuiltAt: now,
      code: null,
      name: null,
      type: null,
      level: null,
      status: null,
      isVirtual: null,
      isEntity: null,
      path: null,
      customAttributes: null,
      pathCodes: null,
    };
    expect(selectOrganizationDocumentSchema.safeParse(baseOrgRow).success).toBe(true);
    expect(selectOrganizationDocumentSchema.safeParse({ ...baseOrgRow, code: 42 }).success).toBe(false);
  });
});
