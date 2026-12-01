import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import createApp from "@iam/api-core/core/create-app";
import { createInternalAuthenticationHandler } from "@iam/api-core/middlewares/internal-client-authentication";
import { ClientStatus, OrganizationDocumentSchema, OrganizationStatus, OrganizationType } from "@iam/contracts";
import { customAttributeDefinitions, organizationClosures, organizationDocuments, organizations } from "@iam/db/schema";
import { createDrizzlePostgresTestHarness, type DrizzlePostgresTestHarness } from "@iam/db/testing";
import {
  createOrganizationDocumentQueryRepository,
  createOrganizationDocumentQueryService,
  ORGANIZATION_DOCUMENT_SCHEMA_VERSION,
} from "@iam/documents/organization";
import {
  createOrganizationDocumentProcessor,
  type OrganizationOutboxJobPayload,
  type OrganizationRebuildJobPayload,
} from "@iam/documents/organization/worker";
import type { GenericClientRuntimeDto } from "@iam/domain/client";
import { createDatabaseResource } from "@integration-api/composition/resources";
import { createInternalMiddlewares } from "@integration-api/routes/internal/_middleware";
import { createOrganizationHandlers } from "@integration-api/routes/internal/organization/organization.handlers";
import { createOrganizationRoute } from "@integration-api/routes/internal/organization/organization.index";
import appConfig from "@integration-api/testing/internal-http.config";
import { eq, sql } from "drizzle-orm";
import pino from "pino";

const now = new Date("2026-10-14T00:00:00.000Z");
const internalClient: GenericClientRuntimeDto = {
  id: 1,
  clientCode: "organization-document",
  clientName: "Organization Search",
  clientSecret: "organization-document-secret",
  status: ClientStatus.Enable,
  isDelete: false,
  description: null,
  extAttributes: {},
  url: null,
  createTime: now,
  updateTime: now,
};
let harness: DrizzlePostgresTestHarness;
let queryResource: ReturnType<typeof createDatabaseResource>;
let server: ReturnType<typeof Bun.serve>;
const requestLog: string[] = [];

beforeAll(async () => {
  harness = await createDrizzlePostgresTestHarness();
  queryResource = createDatabaseResource(harness.databaseUrl, "test-organization-query", true);
  const app = createOrganizationApp();
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
});
beforeEach(async () => {
  requestLog.length = 0;
  await harness.reset();
});
afterAll(async () => {
  await server?.stop(true);
  await queryResource?.close();
  await harness?.close();
});

describe("Organization Filter DSL through authenticated Internal HTTP and PostgreSQL", () => {
  test("pages published organizations with defaults and preserves precise totals for empty and beyond-last pages", async () => {
    const empty = await searchRequest({ paginate: true });
    expect(empty.status).toBe(200);
    expect(empty.body.data).toEqual({ items: [], total: 0, page: 1, pageSize: 50 });
    await seedTree();
    await publishAll();
    const first = await searchRequest({ paginate: true, pageSize: 2 });
    expect(first.status).toBe(200);
    expect(first.body.data).toEqual({
      items: [
        { code: "DEPT", name: "已发布部门" },
        { code: "COMPANY", name: "公司" },
      ],
      total: 4,
      page: 1,
      pageSize: 2,
    });
    const beyond = await searchRequest({ paginate: true, page: 3, pageSize: 2 });
    expect(beyond.status).toBe(200);
    expect(beyond.body.data).toEqual({ items: [], total: 4, page: 3, pageSize: 2 });
    const defaults = await searchRequest({ paginate: true });
    expect(defaults.body.data).toMatchObject({ total: 4, page: 1, pageSize: 50 });
    expect(defaults.body.data.items).toHaveLength(4);
    const last = await searchRequest({ paginate: true, page: 2, pageSize: 3 });
    expect(last.body.data).toEqual({ items: [{ code: "OTHER", name: "另一个根" }], total: 4, page: 2, pageSize: 3 });
    const noMatch = await searchRequest({
      paginate: true,
      page: 7,
      pageSize: 1,
      filter: { field: "code", op: "eq", value: "absent" },
    });
    expect(noMatch.body.data).toEqual({ items: [], total: 0, page: 7, pageSize: 1 });
    for (const [page, pageSize] of [
      [Number.MAX_SAFE_INTEGER, 1],
      [4_503_599_627_370_496, 2],
    ]) {
      const deep = await searchRequest({ paginate: true, page, pageSize });
      expect(deep.status).toBe(200);
      expect(deep.body.data).toEqual({ items: [], total: 4, page, pageSize });
    }
    const explicitOff = await searchRequest({ paginate: false });
    expect(explicitOff.body.data).toEqual({ ...defaults.body.data, page: null, pageSize: null });
  });
  test("Internal exposes only the published organization attribute object and excludes it from matching and sorting", async () => {
    await seedTree();
    await publishAll();
    const prior = await detail("DEPT");
    expect(prior.status).toBe(200);
    expect(prior.body.data).not.toHaveProperty("customAttributes");

    await harness.db.insert(customAttributeDefinitions).values({
      entityType: "organization",
      code: "cost_center",
      displayName: "Cost center",
      valueType: "number",
    });
    await harness.db
      .update(organizations)
      .set({ customAttributes: { cost_center: 0 } })
      .where(eq(organizations.orgCode, "DEPT"));
    const beforePublication = await detail("DEPT");
    expect(beforePublication).toEqual(prior);

    await publishAll();
    const current = await detail("DEPT");
    expect(current.status).toBe(200);
    expect(current.body.data.customAttributes).toEqual({ cost_center: 0 });
    expect(current.body.data.path.at(-1)).not.toHaveProperty("customAttributes");

    const filter = { field: "code", op: "eq", value: "DEPT" };
    const chosen = await searchRequest({ filter, select: ["customAttributes"] });
    expect(chosen.status).toBe(200);
    expect(chosen.body.data.items).toEqual([{ customAttributes: { cost_center: 0 } }]);
    const defaults = await searchRequest({ filter });
    expect(defaults.body.data.items).toEqual([{ code: "DEPT", name: "已发布部门" }]);
    for (const invalid of [
      { select: ["customAttributes.cost_center"] },
      { select: ["path.customAttributes"] },
      { filter: { field: "customAttributes.cost_center", op: "eq", value: 0 } },
      { sort: [{ field: "customAttributes", direction: "asc" }] },
      { sort: [{ field: "customAttributes.cost_center", direction: "asc" }] },
    ]) {
      const rejected = await searchRequest(invalid);
      expect(rejected.status).toBe(422);
    }
  });

  test("rejects invalid or conflicting pagination parameters without coercion", async () => {
    for (const value of [0, -1, 1.5, "1", null, true, Number.MAX_SAFE_INTEGER + 1]) {
      for (const field of ["page", "pageSize"]) {
        const result = await searchRequest({ paginate: true, [field]: value });
        expect(result.status).toBe(422);
        expect(result.body).toMatchObject({ code: "COMMON.VALIDATION_FAILED" });
      }
    }
    for (const body of [
      { paginate: true, pageSize: 501 },
      { paginate: true, page: Number.MAX_SAFE_INTEGER, pageSize: 2 },
      { paginate: true, page: 4_503_599_627_370_497, pageSize: 2 },
      { pageSize: 50 },
      { paginate: false, page: 1 },
      { paginate: false, page: 1, pageSize: 50 },
    ]) {
      const result = await searchRequest(body);
      expect(result.status).toBe(422);
    }
  });
  test("sorts organizations globally by typed roots and keeps hidden ID ties and path order", async () => {
    const roots = [
      { id: 50, code: "F", name: "a", level: 1, isVirtual: true, isEntity: false },
      { id: 30, code: "B", name: "a", level: 3, isVirtual: false, isEntity: true },
      { id: 20, code: "C", name: "Z", level: 2, isVirtual: false, isEntity: true },
      { id: 40, code: "A", name: "a", level: 1, isVirtual: false, isEntity: true },
      { id: 10, code: "D", name: "a", level: 1, isVirtual: false, isEntity: true },
    ];
    await harness.db.insert(organizationDocuments).values(
      roots.map(({ id, ...fields }) => {
        const node = { code: fields.code, name: fields.name, type: OrganizationType.Company };
        return {
          organizationId: id,
          schemaVersion: ORGANIZATION_DOCUMENT_SCHEMA_VERSION,
          sourceVersion: "1",
          searchVisible: true,
          ...publishedFields(
            OrganizationDocumentSchema.parse({
              ...fields,
              type: OrganizationType.Company,
              status: OrganizationStatus.Enable,
              path: Array.from({ length: fields.level }, (_, index) => ({
                ...(index === fields.level - 1 ? node : { ...node, code: `ancestor-${index}` }),
                level: index + 1,
                distanceToTarget: fields.level - index - 1,
              })),
            }),
          ),
        };
      }),
    );
    for (const [sort, codes] of [
      [[{ field: "name", direction: "asc" }], ["C", "D", "B", "A", "F"]],
      [[{ field: "level", direction: "desc" }], ["B", "C", "D", "A", "F"]],
      [
        [
          { field: "isVirtual", direction: "desc" },
          { field: "name", direction: "asc" },
          { field: "level", direction: "desc" },
        ],
        ["F", "C", "B", "D", "A"],
      ],
      [[{ field: "isEntity", direction: "asc" }], ["F", "D", "C", "B", "A"]],
    ] as const) {
      const result = await searchRequest({ sort, select: ["code"] });
      expect(result.status).toBe(200);
      expect(result.body.data.items).toEqual(codes.map((code) => ({ code })));
    }
    const paths = await searchRequest({ sort: [{ field: "level", direction: "desc" }], select: ["path.code"] });
    expect(paths.body.data.items[0]).toEqual({ path: [{ code: "ancestor-0" }, { code: "ancestor-1" }, { code: "B" }] });
    const defaults = await searchRequest({ select: ["code"] });
    expect(defaults.body.data.items).toEqual(["D", "C", "B", "A", "F"].map((code) => ({ code })));
    const page = await searchRequest({
      paginate: true,
      page: 2,
      pageSize: 2,
      sort: [
        { field: "isVirtual", direction: "desc" },
        { field: "name", direction: "asc" },
        { field: "level", direction: "desc" },
      ],
      select: ["code"],
    });
    expect(page.status).toBe(200);
    expect(page.body.data).toEqual({ items: [{ code: "B" }, { code: "D" }], total: 5, page: 2, pageSize: 2 });
  });
  test("rejects invalid organization sort fields, directions and budgets through authenticated HTTP", async () => {
    for (const sort of [
      null,
      "name",
      [],
      [{ field: "name" }],
      [{ field: "name", direction: "ASC" }],
      [{ field: "name", direction: "asc", nulls: "first" }],
      Array.from({ length: 4 }, () => ({ field: "name", direction: "asc" })),
      ...[
        "id",
        "organizationId",
        "searchVisible",
        "path",
        "path.code",
        "organization.code",
        "name ",
        "__proto__",
        "name;DROP TABLE organization_document",
      ].map((field) => [{ field, direction: "asc" }]),
    ]) {
      const result = await searchRequest({ sort });
      expect(result.status).toBe(422);
    }
  });
  test("rejects invalid result controls, private paths and empty filters through authenticated HTTP", async () => {
    for (const body of [
      { paginate: "false" },
      { paginate: null },
      { paginate: 0 },
      { page: 1 },
      { paginate: false, pageSize: 50 },
      { filter: null },
      { filter: {} },
      { select: [] },
      { select: null },
      { select: "name" },
      { clientCode: "other" },
      ...[
        "*",
        "id",
        "organizationId",
        "searchVisible",
        "path[0].code",
        "path.0.code",
        "path[0:1]",
        "alias:name",
        "count(path)",
      ].map((field) => ({ select: [field] })),
    ]) {
      const result = await searchRequest(body);
      expect(result.status).toBe(422);
      expect(result.body).toMatchObject({ code: "COMMON.VALIDATION_FAILED" });
    }
  });
  test("omitted filter uses organization identity fields and explicit select retains every path node", async () => {
    const empty = await searchRequest({});
    expect(empty.body.data).toEqual({ items: [], total: 0, page: null, pageSize: null });
    await seedTree();
    await publishAll();
    const defaults = await searchRequest({});
    expect(defaults.status).toBe(200);
    expect(defaults.body.data).toEqual({
      items: [
        { code: "DEPT", name: "已发布部门" },
        { code: "COMPANY", name: "公司" },
        { code: "ROOT", name: "根组织" },
        { code: "OTHER", name: "另一个根" },
      ],
      total: 4,
      page: null,
      pageSize: null,
    });
    const selected = await searchRequest({
      filter: { exists: { path: "path", where: { field: "code", op: "eq", value: "COMPANY" } } },
      paginate: false,
      select: ["path.code", "path.code", "level"],
    });
    expect(selected.status).toBe(200);
    expect(selected.body.data).toEqual({
      items: [
        { level: 3, path: [{ code: "ROOT" }, { code: "COMPANY" }, { code: "DEPT" }] },
        { level: 2, path: [{ code: "ROOT" }, { code: "COMPANY" }] },
      ],
      total: 2,
      page: null,
      pageSize: null,
    });
    const parent = await searchRequest({
      filter: { field: "code", op: "eq", value: "DEPT" },
      select: ["path.code", "path"],
    });
    const full = await detail("DEPT");
    expect(parent.body.data.items).toEqual([{ path: full.body.data.path }]);
    const paged = await searchRequest({
      paginate: true,
      pageSize: 1,
      filter: { exists: { path: "path", where: { field: "code", op: "eq", value: "COMPANY" } } },
      sort: [{ field: "level", direction: "desc" }],
      select: ["path.code", "path.code"],
    });
    expect(paged.body.data).toEqual({
      items: [{ path: [{ code: "ROOT" }, { code: "COMPANY" }, { code: "DEPT" }] }],
      total: 2,
      page: 1,
      pageSize: 1,
    });
  });

  test("exact details share published facts with search and do not require current source visibility", async () => {
    await seedTree();
    const unpublished = await detail("ROOT");
    expect(unpublished.status).toBe(404);
    await publishAll();
    const matches = await search({ field: "code", op: "eq", value: "ROOT" });
    await harness.db
      .update(organizations)
      .set({ orgName: "New source name", isDelete: true })
      .where(eq(organizations.id, 30));
    const published = await detail("ROOT");
    expect(published.status).toBe(200);
    expect(published.body.data).toEqual(matches.body.data.items[0]);
    expect(published.body.data.status).toBe(OrganizationStatus.Disable);
  });

  test("exact details distinguish absent current entries and corrupt published documents", async () => {
    await seedTree();
    await publishAll();
    await harness.sql`UPDATE organization_document SET path_codes=ARRAY['DRIFT'] WHERE organization_id=30`;
    const corrupt = await detail("ROOT");
    expect(corrupt.status).toBe(503);
    await tombstone(30);
    const removed = await detail("ROOT");
    expect(removed.status).toBe(404);
    await harness.sql`UPDATE organization_document SET schema_version=999 WHERE organization_id=20`;
    const outdated = await detail("COMPANY");
    expect(outdated.status).toBe(404);
  });
  test("returns matching published facts, full ancestor path and stable internal-ID ordering across all statuses", async () => {
    await seedTree();
    await publishAll();
    await harness.db
      .update(organizations)
      .set({ orgName: "源表新部门", status: OrganizationStatus.Disable, isDelete: true })
      .where(eq(organizations.id, 10));

    const result = await search({
      field: "status",
      op: "in",
      value: [OrganizationStatus.Enable, OrganizationStatus.Pause, OrganizationStatus.Disable],
    });
    expect(result.status).toBe(200);
    expect(result.body.data.items.map((document: { code: string }) => document.code)).toEqual([
      "DEPT",
      "COMPANY",
      "ROOT",
      "OTHER",
    ]);
    expect(result.body.data.items[0]).toEqual({
      code: "DEPT",
      name: "已发布部门",
      type: OrganizationType.Department,
      status: OrganizationStatus.Enable,
      level: 3,
      isVirtual: false,
      isEntity: true,
      path: [
        { code: "ROOT", name: "根组织", type: OrganizationType.Company, level: 1, distanceToTarget: 2 },
        { code: "COMPANY", name: "公司", type: OrganizationType.Company, level: 2, distanceToTarget: 1 },
        { code: "DEPT", name: "已发布部门", type: OrganizationType.Department, level: 3, distanceToTarget: 0 },
      ],
    });
    const oldFacts = await search({
      and: [
        { field: "name", op: "eq", value: "已发布部门" },
        { field: "status", op: "eq", value: OrganizationStatus.Enable },
      ],
    });
    expect(oldFacts.body.data.items.map((document: { code: string }) => document.code)).toEqual(["DEPT"]);
    const paged = await searchRequest({ paginate: true, pageSize: 4, select: ["code", "status"] });
    expect(paged.status).toBe(200);
    expect(paged.body.data).toEqual({
      items: [
        { code: "DEPT", status: OrganizationStatus.Enable },
        { code: "COMPANY", status: OrganizationStatus.Pause },
        { code: "ROOT", status: OrganizationStatus.Disable },
        { code: "OTHER", status: OrganizationStatus.Enable },
      ],
      total: 4,
      page: 1,
      pageSize: 4,
    });
  });

  test("binds composed exists conditions to one path node while independent exists can match distinct nodes", async () => {
    await seedTree();
    await publishAll();
    const sameNode = await search({
      exists: {
        path: "path",
        where: {
          and: [
            { field: "code", op: "eq", value: "ROOT" },
            { field: "level", op: "eq", value: 2 },
          ],
        },
      },
    });
    expect(sameNode.status).toBe(200);
    expect(sameNode.body.data.items).toEqual([]);
    const distinctNodes = await search({
      and: [
        { exists: { path: "path", where: { field: "code", op: "eq", value: "ROOT" } } },
        { exists: { path: "path", where: { field: "level", op: "eq", value: 2 } } },
      ],
    });
    expect(distinctNodes.status).toBe(200);
    expect(distinctNodes.body.data.items.map((document: { code: string }) => document.code)).toEqual([
      "DEPT",
      "COMPANY",
    ]);
    const immediateParent = await search({
      exists: {
        path: "path",
        where: {
          and: [
            { field: "code", op: "eq", value: "COMPANY" },
            { field: "distanceToTarget", op: "eq", value: 1 },
            { field: "type", op: "eq", value: OrganizationType.Company },
            { field: "name", op: "eq", value: "公司" },
          ],
        },
      },
    });
    expect(immediateParent.body.data.items.map((document: { code: string }) => document.code)).toEqual(["DEPT"]);
  });

  test("includes the subtree root itself and applies precise scalar and boolean combinations", async () => {
    await seedTree();
    await publishAll();
    const subtree = await search({ exists: { path: "path", where: { field: "code", op: "eq", value: "COMPANY" } } });
    expect(subtree.status).toBe(200);
    expect(subtree.body.data.items.map((document: { code: string }) => document.code)).toEqual(["DEPT", "COMPANY"]);
    const scoped = await search({
      and: [
        { exists: { path: "path", where: { field: "code", op: "eq", value: "ROOT" } } },
        { field: "level", op: "in", value: [2, 3] },
        { field: "isVirtual", op: "eq", value: false },
        { field: "isEntity", op: "eq", value: true },
        {
          or: [
            { field: "type", op: "eq", value: OrganizationType.Department },
            { not: { field: "status", op: "eq", value: OrganizationStatus.Pause } },
          ],
        },
      ],
    });
    expect(scoped.body.data.items.map((document: { code: string }) => document.code)).toEqual(["DEPT"]);
    const whitespace = await search({ field: "code", op: "eq", value: " COMPANY " });
    const caseVariant = await search({ field: "code", op: "eq", value: "company" });
    expect(whitespace.body.data.items).toEqual([]);
    expect(caseVariant.body.data.items).toEqual([]);
  });

  test("matches representable strings and short-circuits invalid Unicode in roots and path candidates", async () => {
    const code = '字面\\u0000"\\\n😀';
    const node = { code, name: "Special organization", type: OrganizationType.Department, level: 1 };
    await harness.db.insert(organizationDocuments).values({
      ...node,
      organizationId: 1,
      schemaVersion: ORGANIZATION_DOCUMENT_SCHEMA_VERSION,
      sourceVersion: "1",
      searchVisible: true,
      status: OrganizationStatus.Enable,
      isVirtual: false,
      isEntity: true,
      path: [{ ...node, distanceToTarget: 0 }],
      pathCodes: [code],
    });
    const invalid = ["\u0000", "\ud800", "\udc00"];
    const values = [...invalid, ...Array.from({ length: 46 }, (_, i) => `missing-${i}`), code];
    for (const wrap of [
      (condition: unknown) => condition,
      (condition: unknown) => ({ exists: { path: "path", where: condition } }),
    ]) {
      const member = await searchRequest({
        filter: wrap({ field: "code", op: "in", value: values }),
        select: ["code"],
      });
      expect(member.status).toBe(200);
      expect(member.body.data.items).toEqual([{ code }]);
      const invalidOnly = await searchRequest({ filter: wrap({ field: "code", op: "in", value: invalid }) });
      expect(invalidOnly.status).toBe(200);
      expect(invalidOnly.body.data.items).toEqual([]);
      const negated = await searchRequest({
        filter: { not: wrap({ field: "code", op: "eq", value: "\u0000" }) },
        select: ["code"],
      });
      expect(negated.status).toBe(200);
      expect(negated.body.data.items).toEqual([{ code }]);
    }
  });

  test("omits unpublished, missing and old-schema documents without applying a source-coverage gate", async () => {
    await seedTree();
    const unpublished = await search({ exists: { path: "path", where: { field: "code", op: "eq", value: "ROOT" } } });
    expect(unpublished.status).toBe(200);
    expect(unpublished.body.data.items).toEqual([]);
    await publishAll();
    await harness.db.delete(organizationDocuments).where(eq(organizationDocuments.organizationId, 10));
    await harness.db
      .update(organizationDocuments)
      .set({ schemaVersion: 1 })
      .where(eq(organizationDocuments.organizationId, 20));
    await tombstone(40);
    const available = await search({ exists: { path: "path", where: { field: "code", op: "eq", value: "ROOT" } } });
    expect(available.status).toBe(200);
    expect(available.body.data.items.map((document: { code: string }) => document.code)).toEqual(["ROOT"]);
    const paged = await searchRequest({
      paginate: true,
      pageSize: 1,
      filter: { exists: { path: "path", where: { field: "code", op: "eq", value: "ROOT" } } },
      select: ["code"],
    });
    expect(paged.status).toBe(200);
    expect(paged.body.data).toEqual({ items: [{ code: "ROOT" }], total: 1, page: 1, pageSize: 1 });
  });

  test("serves whole paths as published and rejects malformed containers encountered by partial selection", async () => {
    await seedTree();
    await publishAll();
    const filter = { field: "code", op: "eq", value: "DEPT" };
    await harness.sql`UPDATE organization_document SET path = jsonb_set(path, '{0,distanceToTarget}', '0')
      WHERE organization_id = 10`;
    const selected = await searchRequest({ filter, select: ["path"] });
    expect(selected.status).toBe(200);
    expect(selected.body.data.items[0].path[0].distanceToTarget).toBe(0);
    const strict = await detail("DEPT");
    expect(strict.status).toBe(503);

    await harness.sql`UPDATE organization_document SET path = jsonb_set(path, '{0,code}', '{"private":"opaque"}')
      WHERE organization_id = 10`;
    expect((await searchRequest({ filter, select: ["path.code"] })).status).toBe(503);
    expect((await searchRequest({ filter, select: ["path"] })).status).toBe(200);
    await harness.sql`UPDATE organization_document SET path = '[null]' WHERE organization_id = 10`;
    const scalars = await searchRequest({ filter });
    expect(scalars.status).toBe(200);
    expect(scalars.body.data.items).toEqual([{ code: "DEPT", name: "已发布部门" }]);
    const attributes = await searchRequest({ filter, select: ["customAttributes"] });
    expect(attributes.status).toBe(200);
    expect(attributes.body.data.items).toEqual([{}]);
    const partial = await searchRequest({ filter, select: ["path.code"] });
    expect(partial.status).toBe(503);
    expect(partial.body).toMatchObject({ code: "ORGANIZATION_DOCUMENT_UNAVAILABLE", data: null });
    expect(requestLog.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        event: "api.error.handled",
        requestId: expect.any(String),
        err: expect.objectContaining({
          diagnostic: { failureStage: "integrity", errorClass: "Error", documentId: 10, failurePath: "path" },
        }),
      }),
    );
  });

  test("validates the selected top-level columns only on the requested page", async () => {
    await seedTree();
    await publishAll();
    await harness.sql`UPDATE organization_document SET status = 999 WHERE organization_id = 20`;
    const first = await searchRequest({ paginate: true, pageSize: 1, select: ["code", "status"] });
    expect(first.status).toBe(200);
    expect(first.body.data).toEqual({
      items: [{ code: "DEPT", status: OrganizationStatus.Enable }],
      total: 4,
      page: 1,
      pageSize: 1,
    });
    const corrupt = await searchRequest({ paginate: true, page: 2, pageSize: 1, select: ["status"] });
    expect(corrupt.status).toBe(503);
    expect(corrupt.body).toMatchObject({ code: "ORGANIZATION_DOCUMENT_UNAVAILABLE", data: null });
    const unselected = await searchRequest({ paginate: true, page: 2, pageSize: 1, select: ["code"] });
    expect(unselected.status).toBe(200);
    expect(unselected.body.data.items).toEqual([{ code: "COMPANY" }]);
    const beyond = await searchRequest({ paginate: true, page: 5, pageSize: 1 });
    expect(beyond.status).toBe(200);
    expect(beyond.body.data).toEqual({ items: [], total: 4, page: 5, pageSize: 1 });
  });

  test("reports ambiguous published codes while search returns every exact match", async () => {
    await seedTree();
    await publishAll();
    await harness.sql`INSERT INTO organization_document
      (organization_id, schema_version, source_version, search_visible, code, name, type, level, status,
        is_virtual, is_entity, path, path_codes)
      SELECT 31, schema_version, source_version, search_visible, code, name, type, level, status,
        is_virtual, is_entity, path, path_codes FROM organization_document WHERE organization_id = 30`;
    const ambiguous = await detail("ROOT");
    expect(ambiguous.status).toBe(503);
    const matches = await searchRequest({ filter: { field: "code", op: "eq", value: "ROOT" } });
    expect(matches.status).toBe(200);
    expect(matches.body.data.total).toBe(2);
  });

  test("maps the independent two-second PostgreSQL statement deadline before the handler budget", async () => {
    await seedTree();
    await publishAll();
    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = harness.sql.begin(async (transaction) => {
      await transaction`LOCK TABLE organization_document IN ACCESS EXCLUSIVE MODE`;
      locked.resolve();
      await release.promise;
    });
    try {
      await locked.promise;
      const startedAt = performance.now();
      const timedOut = await searchRequest({
        paginate: true,
        page: Number.MAX_SAFE_INTEGER,
        pageSize: 1,
        filter: { field: "code", op: "eq", value: "probe-filter-value" },
      });
      const elapsedMs = performance.now() - startedAt;
      expect(timedOut.status).toBe(503);
      expect(timedOut.body).toMatchObject({ code: "ORGANIZATION_DOCUMENT_UNAVAILABLE", data: null });
      // A held lock cannot produce a result; completion before five seconds proves the DB deadline fired.
      expect(elapsedMs).toBeLessThan(4_500);
      expect(requestLog.map((line) => JSON.parse(line))).toContainEqual(
        expect.objectContaining({
          event: "api.error.handled",
          requestId: expect.any(String),
          err: expect.objectContaining({
            diagnostic: { failureStage: "query", errorClass: "DrizzleQueryError", sqlState: "57014" },
          }),
        }),
      );
      expect(requestLog.join("")).not.toContain("probe-filter-value");
    } finally {
      release.resolve();
      await holder;
    }
    const recovered = await search({ field: "code", op: "eq", value: "ROOT" });
    expect(recovered.status).toBe(200);
  }, 10_000);

  test("returns exactly 500 complete matches and rejects a 501st published match without truncation", async () => {
    const started = performance.now();
    await harness.db.insert(organizationDocuments).values(
      Array.from({ length: 501 }, (_, index) => {
        const organizationId = 501 - index;
        const node = {
          code: `ORG-${organizationId}`,
          name: `Organization ${organizationId}`,
          type: OrganizationType.Company,
        };
        return {
          organizationId,
          schemaVersion: ORGANIZATION_DOCUMENT_SCHEMA_VERSION,
          sourceVersion: "1",
          searchVisible: true,
          ...publishedFields(
            OrganizationDocumentSchema.parse({
              ...node,
              level: 1,
              status: OrganizationStatus.Enable,
              isVirtual: false,
              isEntity: false,
              path: [{ ...node, level: 1, distanceToTarget: 0 }],
            }),
          ),
        };
      }),
    );
    const finalMatch = await search({ field: "code", op: "in", value: ["ORG-501"] });
    expect(finalMatch.status).toBe(200);
    expect(finalMatch.body.data.items).toHaveLength(1);
    const bounded = await search({ not: { field: "code", op: "eq", value: "ORG-501" } });
    expect(bounded.status).toBe(200);
    expect(bounded.body.data.items).toHaveLength(500);
    expect(bounded.body.data.items[0].code).toBe("ORG-1");
    expect(bounded.body.data.items[499].code).toBe("ORG-500");
    expect(bounded.body.data).toMatchObject({ total: 500, page: null, pageSize: null });
    const excessive = await searchRequest({});
    expect(excessive.status).toBe(422);
    expect(excessive.body).toMatchObject({ code: "ORGANIZATION_DOCUMENT_RESULT_TOO_LARGE", data: null });
    const explicitOff = await searchRequest({ paginate: false });
    expect(explicitOff.status).toBe(422);
    const defaults = await searchRequest({ paginate: true });
    expect(defaults.status).toBe(200);
    expect(defaults.body.data).toMatchObject({ total: 501, page: 1, pageSize: 50 });
    expect(defaults.body.data.items).toHaveLength(50);
    const fullPage = await searchRequest({ paginate: true, pageSize: 500 });
    expect(fullPage.status).toBe(200);
    expect(fullPage.body.data).toMatchObject({ total: 501, page: 1, pageSize: 500 });
    expect(fullPage.body.data.items).toHaveLength(500);
    const last = await searchRequest({ paginate: true, page: 2, pageSize: 500 });
    expect(last.body.data).toEqual({
      items: [{ code: "ORG-501", name: "Organization 501" }],
      total: 501,
      page: 2,
      pageSize: 500,
    });
    await harness.db
      .update(organizationDocuments)
      .set({
        name: "AAA-first",
        path: sql`jsonb_set(${organizationDocuments.path}, '{0,name}', '"AAA-first"'::jsonb)`,
      })
      .where(eq(organizationDocuments.organizationId, 501));
    const sorted = await searchRequest({
      paginate: true,
      pageSize: 1,
      sort: [{ field: "name", direction: "asc" }],
      select: ["code"],
    });
    expect(sorted.status).toBe(200);
    expect(sorted.body.data).toEqual({ items: [{ code: "ORG-501" }], total: 501, page: 1, pageSize: 1 });
    expect(performance.now() - started).toBeLessThan(1000);
  }, 60_000);
});

function publishedFields(document: ReturnType<typeof OrganizationDocumentSchema.parse>) {
  return { ...document, pathCodes: document.path.map(({ code }) => code) };
}

async function tombstone(id: number) {
  await harness.sql`UPDATE organization_document SET search_visible = false, code = NULL, name = NULL,
    type = NULL, level = NULL, status = NULL, is_virtual = NULL, is_entity = NULL, path = NULL,
    custom_attributes = NULL, path_codes = NULL WHERE organization_id = ${id}`;
}

async function seedTree() {
  await harness.db.insert(organizations).values([
    {
      id: 30,
      orgCode: "ROOT",
      orgName: "根组织",
      orgType: OrganizationType.Company,
      status: OrganizationStatus.Disable,
      level: 1,
      parentId: -1,
      path: "/30",
      isVirtual: false,
      isEntity: true,
    },
    {
      id: 20,
      orgCode: "COMPANY",
      orgName: "公司",
      orgType: OrganizationType.Company,
      status: OrganizationStatus.Pause,
      level: 2,
      parentId: 30,
      path: "/30/20",
      isVirtual: false,
      isEntity: true,
    },
    {
      id: 10,
      orgCode: "DEPT",
      orgName: "已发布部门",
      orgType: OrganizationType.Department,
      status: OrganizationStatus.Enable,
      level: 3,
      parentId: 20,
      path: "/30/20/10",
      isVirtual: false,
      isEntity: true,
    },
    {
      id: 40,
      orgCode: "OTHER",
      orgName: "另一个根",
      orgType: OrganizationType.Virtual,
      status: OrganizationStatus.Enable,
      level: 1,
      parentId: -1,
      path: "/40",
      isVirtual: true,
      isEntity: false,
    },
  ]);
  await harness.db.insert(organizationClosures).values([
    { ancestorId: 30, descendantId: 30, depth: 0 },
    { ancestorId: 30, descendantId: 20, depth: 1 },
    { ancestorId: 20, descendantId: 20, depth: 0 },
    { ancestorId: 30, descendantId: 10, depth: 2 },
    { ancestorId: 20, descendantId: 10, depth: 1 },
    { ancestorId: 10, descendantId: 10, depth: 0 },
    { ancestorId: 40, descendantId: 40, depth: 0 },
  ]);
}

async function publishAll() {
  const changes: OrganizationOutboxJobPayload[] = [];
  const rebuilds: OrganizationRebuildJobPayload[] = [];
  const processor = createOrganizationDocumentProcessor({
    db: harness.db,
    clock: { nowDate: () => now },
    jobProducer: {
      async enqueueOutboxEntries(payloads) {
        changes.push(...payloads);
        return { enqueued: payloads.length };
      },
      async enqueueRebuilds(payloads) {
        rebuilds.push(...payloads);
        return { enqueued: payloads.length };
      },
    },
  });
  await processor.backfillAllOrganizations();
  for (const change of changes) await processor.processOutbox(change);
  for (const rebuild of rebuilds) await processor.processRebuild(rebuild);
}

function createOrganizationApp() {
  const handlers = createOrganizationHandlers({
    auditLogWriter: { recordAuditLog: async () => undefined },
    organizationDocument: createOrganizationDocumentQueryService({
      repository: createOrganizationDocumentQueryRepository(queryResource.db),
    }),
    organizationService: {
      findOrganizationByCode: async () => null,
      getOrganizationByCode: async () => {
        throw new Error("DSL cannot read source detail");
      },
      setOrganization: async () => true,
      updateOrganization: async () => true,
    },
  });
  return createApp(appConfig, {
    env: { NODE_ENV: "test" },
    logger: pino({}, { write: (line) => requestLog.push(line) }),
    routes: {
      "./src/routes/internal/organization/organization.index.ts": { default: createOrganizationRoute(handlers) },
    },
    middlewares: {
      "./src/routes/internal/_middleware.ts": {
        default: createInternalMiddlewares({
          internalAuthenticationHandler: createInternalAuthenticationHandler({
            getClientBySecret: async (secret) => (secret === internalClient.clientSecret ? internalClient : null),
          }),
        }),
      },
    },
  });
}

async function search(filter: unknown, secret = internalClient.clientSecret) {
  return await searchRequest({ filter, select: Object.keys(OrganizationDocumentSchema.shape) }, secret);
}
async function searchRequest(body: unknown, secret = internalClient.clientSecret) {
  const response = await fetch(new URL("/internal/organizations/search-dsl", server.url), {
    method: "POST",
    headers: { apikey: secret, Client: internalClient.clientCode, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function detail(code: string) {
  const response = await fetch(new URL(`/internal/organizations/${code}`, server.url), {
    headers: { apikey: internalClient.clientSecret, Client: internalClient.clientCode },
  });
  return { status: response.status, body: await response.json() };
}
