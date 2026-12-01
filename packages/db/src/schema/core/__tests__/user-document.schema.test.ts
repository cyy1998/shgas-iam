import { describe, expect, test } from "bun:test";
import { getTableConfig } from "drizzle-orm/pg-core";
import { selectOrganizationDocumentSchema } from "../organization-document";
import { userDocumentRebuildStates } from "../user-document-rebuild-state";
import {
  insertUserDocumentSchema,
  selectUserDocumentSchema,
  updateUserDocumentSchema,
  userDocuments,
} from "../user-documents";

function columnsByProperty(table: typeof userDocuments | typeof userDocumentRebuildStates) {
  return Object.fromEntries(getTableConfig(table).columns.map((column: any) => [column.name, column])) as Record<
    string,
    any
  >;
}

function indexesByName(table: typeof userDocuments | typeof userDocumentRebuildStates) {
  return Object.fromEntries(
    getTableConfig(table).indexes.map((index: any) => [index.config.name, index.config]),
  ) as Record<string, any>;
}

describe("canonical User Document storage", () => {
  test("keeps one row with independently readable scalars and payloads", () => {
    const config = getTableConfig(userDocuments),
      columns = columnsByProperty(userDocuments);
    expect(Object.keys(columns)).toEqual([
      "user_id",
      "subject_identifier",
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
    expect(columns.user_id.primary).toBe(true);
    expect(columns.subject_identifier.notNull).toBe(true);
    expect(columns.source_version).toMatchObject({ columnType: "PgBigIntString", notNull: true });
    expect(columns.public_employments).toMatchObject({ columnType: "PgJsonb", notNull: false });
    expect(config.checks.map((check) => check.name).sort()).toEqual([
      "user_document_custom_attributes_check",
      "user_document_responsibility_target_org_attrs_check",
      "user_document_source_version_positive_check",
      "user_document_v2_visibility_check",
    ]);
    const indexes = indexesByName(userDocuments);
    expect(indexes.user_document_subject_identifier_idx).toMatchObject({ unique: true, method: "btree" });
    expect(indexes.user_document_public_employments_gin_idx).toMatchObject({ method: "gin" });
  });

  test("preserves string and length validation on byte-ordered document schemas", () => {
    const baseUserRow = {
      userId: 1,
      subjectIdentifier: "00000000-0000-4000-8000-000000000001",
      schemaVersion: 2,
      sourceVersion: "1",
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

describe("user document dirty schema", () => {
  test("stores one durable rebuild state row per user", () => {
    const columns = columnsByProperty(userDocumentRebuildStates);
    const indexes = indexesByName(userDocumentRebuildStates);

    expect(columns.user_id.primary).toBe(true);
    expect(columns.version.columnType).toBe("PgBigIntString");
    expect(columns.version.notNull).toBe(true);
    expect(columns.version.hasDefault).toBe(true);
    expect(columns.status.notNull).toBe(true);
    expect(columns.status.hasDefault).toBe(true);
    expect(columns.reason_codes.columnType).toBe("PgJsonb");
    expect(columns.reason_codes.notNull).toBe(true);
    expect(columns.attempts.hasDefault).toBe(true);
    expect(columns.last_error.columnType).toBe("PgText");
    expect(columns.last_job_id.name).toBe("last_job_id");
    expect(indexes.user_document_rebuild_state_status_dirty_at_idx.columns.map((column: any) => column.name)).toEqual([
      "status",
      "dirty_at",
    ]);
    expect(
      indexes.user_document_rebuild_state_status_processing_started_at_idx.columns.map((column: any) => column.name),
    ).toEqual(["status", "processing_started_at"]);
  });
});
