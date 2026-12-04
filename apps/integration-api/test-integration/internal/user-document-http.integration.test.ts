import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import createApp from "@iam/api-core/core/create-app";
import { createInternalAuthenticationHandler } from "@iam/api-core/middlewares/internal-client-authentication";
import { createGenericClientCache } from "@iam/client-snapshot/generic-cache";
import {
  ClientStatus,
  OrganizationLevel,
  OrganizationType,
  RoleAssignmentTargetType,
  RoleKind,
  RoleStatus,
  RoleType,
  UserDocumentSchema,
  UserStatus,
  UserType,
} from "@iam/contracts";
import { createGenericClientRepository } from "@iam/db/client-snapshot";
import {
  clients,
  employments,
  organizationClosures,
  organizations,
  positions,
  roleInclusions,
  roles,
  UserDocumentWorkStatus,
  userDocumentOutboxEntries,
  userDocuments,
  users,
} from "@iam/db/schema";
import { roleAssignments } from "@iam/db/schema/role-assignments";
import { createDrizzlePostgresTestHarness, type DrizzlePostgresTestHarness } from "@iam/db/testing";
import { seedRole, seedRoleAssignment } from "@iam/db/testing/seed";
import { userDocumentPublicationValues } from "@iam/documents/testing";
import {
  createInternalUserDocumentQueryRepository,
  createInternalUserDocumentQueryService,
  createUserDocumentSearchRepository,
  createUserDocumentSearchService,
  type PublishedUserDocument,
  USER_DOCUMENT_SCHEMA_VERSION,
} from "@iam/documents/user";
import { createUserDocumentInvalidation } from "@iam/documents/user/producer";
import {
  createSubjectFactsReader,
  createSubjectFactsRedisCache,
  createSubjectFactsRedisInspector,
  createSubjectFactsRedisPublisher,
} from "@iam/documents/user/subject-facts";
import type { RebuildUserDocumentJobPayload, UserDocumentOutboxJobPayload } from "@iam/documents/user/worker";
import {
  createCurrentUserDocumentProjectionBundle,
  createSubjectAccessAuthorityRepository,
  createUserDocumentUpdateProcessor,
} from "@iam/documents/user/worker";
import type { GenericClientRuntimeDto } from "@iam/domain/client";
import { GenericClientRuntimeDtoSchema, toGenericClientRuntimeDto } from "@iam/domain/client";
import { createUnitOfWork } from "@iam/unit-of-work";
import { createDatabaseResource } from "@integration-api/composition/resources";
import { createInternalMiddlewares } from "@integration-api/routes/internal/_middleware";
import { createUserHandlers } from "@integration-api/routes/internal/user/user.handlers";
import { createUserRoute } from "@integration-api/routes/internal/user/user.index";
import appConfig from "@integration-api/testing/internal-http.config";
import { and, eq, inArray, or } from "drizzle-orm";
import Redis from "ioredis";
import pino from "pino";
import { integrationRedis, resetIntegrationRedisTestDatabase } from "../support/fixture-lifecycle";
import { testReadTimeouts } from "../support/resources.fixture";

const now = new Date("2026-10-26T10:00:00Z");
let pg: DrizzlePostgresTestHarness;
let query: ReturnType<typeof createDatabaseResource>;
let request: ReturnType<typeof createUserRequest>;
beforeAll(async () => {
  pg = await createDrizzlePostgresTestHarness();
  query = createDatabaseResource(pg.databaseUrl, "test-user-query", {
    readOnly: true,
    statementTimeoutMs: testReadTimeouts.statementTimeoutMs,
  });
  request = createUserRequest();
});
beforeEach(async () => {
  await pg.reset();
  await pg.sql`TRUNCATE position, role_assignment RESTART IDENTITY`;
});
afterAll(async () => {
  await query?.close();
  await pg?.close();
});
afterEach(resetIntegrationRedisTestDatabase);

test("omitted filter returns the non-paginated identity selection", async () => {
  const empty = await request("/search-dsl", {});
  expect(empty.body.data).toEqual({ items: [], total: 0, page: null, pageSize: null });
  await insertPublications(publication(1));
  const result = await request("/search-dsl", {});
  expect(result.status).toBe(200);
  expect(result.body.data).toEqual({
    items: [{ subjectIdentifier: publication(1).subjectIdentifier, username: "user-1" }],
    total: 1,
    page: null,
    pageSize: null,
  });
  const disabled = await request("/search-dsl", { paginate: false });
  expect(disabled.body).toEqual(result.body);
});

test("explicit pagination returns the requested identity page and exact total", async () => {
  await insertPublications([publication(2), publication(1)]);
  const result = await request("/search-dsl", { paginate: true, page: 2, pageSize: 1 });
  expect(result.status).toBe(200);
  expect(result.body.data).toEqual({
    items: [{ subjectIdentifier: publication(2).subjectIdentifier, username: "user-2" }],
    total: 2,
    page: 2,
    pageSize: 1,
  });
});

test("pagination defaults and empty or beyond-last pages preserve the exact count", async () => {
  const empty = await request("/search-dsl", { paginate: true });
  expect(empty.status).toBe(200);
  expect(empty.body.data).toEqual({ items: [], total: 0, page: 1, pageSize: 50 });
  await insertPublications(Array.from({ length: 51 }, (_, i) => publication(i + 1)));
  const first = await request("/search-dsl", { paginate: true });
  expect(first.status).toBe(200);
  expect(first.body.data.items).toHaveLength(50);
  expect(first.body.data).toMatchObject({ total: 51, page: 1, pageSize: 50 });
  const last = await request("/search-dsl", { paginate: true, page: 2 });
  expect(last.body.data).toEqual({
    items: [{ subjectIdentifier: publication(51).subjectIdentifier, username: "user-51" }],
    total: 51,
    page: 2,
    pageSize: 50,
  });
  const deep = await request("/search-dsl", { paginate: true, page: Number.MAX_SAFE_INTEGER, pageSize: 1 });
  expect(deep.status).toBe(200);
  expect(deep.body.data).toEqual({ items: [], total: 51, page: Number.MAX_SAFE_INTEGER, pageSize: 1 });
  const beyond = await request("/search-dsl", { paginate: true, page: 3 });
  expect(beyond.body.data).toEqual({ items: [], total: 51, page: 3, pageSize: 50 });
  const absent = await request("/search-dsl", {
    paginate: true,
    page: 7,
    pageSize: 1,
    filter: { field: "username", op: "eq", value: "absent" },
  });
  expect(absent.body.data).toEqual({ items: [], total: 0, page: 7, pageSize: 1 });
});

test("pagination sorts the complete 501-user set before selecting a page", async () => {
  await insertPublications(
    Array.from({ length: 501 }, (_, i) => {
      const row = publication(501 - i);
      return { ...row, document: { ...row.document, name: String(501 - i).padStart(4, "0") } };
    }),
  );
  const maximum = await request("/search-dsl", { paginate: true, pageSize: 500 });
  expect(maximum.status).toBe(200);
  expect(maximum.body.data.items).toHaveLength(500);
  expect(maximum.body.data).toMatchObject({ total: 501, page: 1, pageSize: 500 });
  const sorted = await request("/search-dsl", {
    paginate: true,
    pageSize: 2,
    sort: [{ field: "name", direction: "desc" }],
    select: ["username"],
  });
  expect(sorted.status).toBe(200);
  expect(sorted.body.data).toEqual({
    items: [{ username: "user-501" }, { username: "user-500" }],
    total: 501,
    page: 1,
    pageSize: 2,
  });
  const last = await request("/search-dsl", { paginate: true, page: 2, pageSize: 500, select: ["username"] });
  expect(last.body.data).toEqual({ items: [{ username: "user-501" }], total: 501, page: 2, pageSize: 500 });
  for (const controls of [{}, { paginate: false }]) {
    const disabled = await request("/search-dsl", controls);
    expect(disabled.status).toBe(422);
    expect(disabled.body.data).toBeNull();
  }
});

test("rejects unsafe or wrongly typed pagination controls without coercion", async () => {
  for (const body of [
    ...["true", 1, null, [], {}].map((paginate) => ({ paginate })),
    ...["1", null, 0, -1, 1.1, Number.MAX_SAFE_INTEGER + 1, true].flatMap((value) => [
      { paginate: true, page: value },
      { paginate: true, pageSize: value },
    ]),
    { paginate: true, pageSize: 501 },
    { paginate: true, page: Number.MAX_SAFE_INTEGER, pageSize: 2 },
    { paginate: true, page: Number.MAX_SAFE_INTEGER },
    { page: 1 },
    { pageSize: 50 },
    { paginate: false, page: 1 },
    { paginate: false, pageSize: 50 },
  ]) {
    const result = await request("/search-dsl", body);
    expect(result.status).toBe(422);
    expect(result.body).toMatchObject({ code: "COMMON.VALIDATION_FAILED" });
  }
});

test("pages scalar selections without reading unselected employment data", async () => {
  await insertPublications([publication(1), publication(2)]);
  await pg.sql`UPDATE user_document SET public_employments='[{}]', employment_roles='{"global":[[]],"clients":{}}' WHERE user_id=2`;
  const first = await request("/search-dsl", {
    paginate: true,
    pageSize: 1,
    select: ["username"],
    filter: { field: "status", op: "eq", value: UserStatus.Enable },
  });
  expect(first.status).toBe(200);
  expect(first.body.data).toEqual({ items: [{ username: "user-1" }], total: 2, page: 1, pageSize: 1 });
  const second = await request("/search-dsl", { paginate: true, page: 2, pageSize: 1, select: ["username"] });
  expect(second.status).toBe(200);
  expect(second.body.data).toEqual({ items: [{ username: "user-2" }], total: 2, page: 2, pageSize: 1 });
  const beyond = await request("/search-dsl", { paginate: true, page: 3, pageSize: 1 });
  expect(beyond.status).toBe(200);
  expect(beyond.body.data).toEqual({ items: [], total: 2, page: 3, pageSize: 1 });
});

test("sorts users by unselected root fields with bytewise strings, nulls last and hidden ID ties", async () => {
  const rows = [
    { id: 5, name: "a", mobile: null, status: UserStatus.Enable },
    { id: 3, name: "a", mobile: "10", status: UserStatus.Disable },
    { id: 2, name: "Z", mobile: "2", status: UserStatus.Pause },
    { id: 4, name: "b", mobile: "10", status: UserStatus.Enable },
    { id: 1, name: "a", mobile: "10", status: UserStatus.Enable },
  ];
  await insertPublications(
    rows.map(({ id, ...fields }) => {
      const row = publication(id);
      return { ...row, document: { ...row.document, ...fields } };
    }),
  );
  for (const [sort, expected] of [
    [[{ field: "mobile", direction: "asc" }], [1, 3, 4, 2, 5]],
    [[{ field: "mobile", direction: "desc" }], [2, 1, 3, 4, 5]],
    [[{ field: "name", direction: "asc" }], [2, 1, 3, 5, 4]],
    [[{ field: "name", direction: "desc" }], [4, 1, 3, 5, 2]],
    [
      [
        { field: "status", direction: "desc" },
        { field: "mobile", direction: "asc" },
        { field: "name", direction: "desc" },
      ],
      [3, 2, 4, 1, 5],
    ],
  ] as const) {
    const result = await request("/search-dsl", { sort, select: ["username"] });
    expect(result.status).toBe(200);
    expect(result.body.data.items).toEqual(expected.map((id) => ({ username: `user-${id}` })));
  }
});

test("rejects invalid user sort fields, directions and budgets through authenticated HTTP", async () => {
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
      "userId",
      "sourceVersion",
      "employments",
      "employments.isPrimary",
      "employments.roles",
      "employments.clientAuthorizations.clientCode",
      "name ",
      "__proto__",
      "name;DROP TABLE user_document",
    ].map((field) => [{ field, direction: "asc" }]),
  ]) {
    const result = await request("/search-dsl", { sort });
    expect(result.status).toBe(422);
  }
});

test("rejects malformed query controls and private or non-field selections through authenticated HTTP", async () => {
  for (const body of [
    { paginate: "false" },
    { paginate: null },
    { paginate: 0 },
    { page: 1 },
    { paginate: false, pageSize: 50 },
    { page: null },
    { filter: null },
    { filter: {} },
    {
      filter: {
        exists: { path: "employments.globalRoles", where: { field: "code", op: "eq", value: "global:reviewer" } },
      },
    },
    { select: [] },
    { select: null },
    { select: "name" },
    { clientCode: "beta" },
    { sort: [] },
    ...[
      "*",
      "id",
      "sourceVersion",
      "employments.clientAuthorizations",
      "employments.clientAuthorizations.clientCode",
      "employments.globalRoles",
      "employments[0]",
      "employments.0.roles",
      "employments.roles[0:1]",
      "alias:name",
      "count(employments)",
      "name ",
      "name.__proto__",
    ].map((field) => ({ select: [field] })),
  ]) {
    const result = await request("/search-dsl", body);
    expect(result.status).toBe(422);
    expect(result.body).toMatchObject({ code: "COMMON.VALIDATION_FAILED" });
  }
});

test("select preserves all employments, paths, nulls and empty arrays after Client projection", async () => {
  const row = publication(1);
  const organization = {
    code: "CHILD",
    name: "Child",
    type: OrganizationType.Department,
    path: [
      { code: "ROOT", name: "Root", type: OrganizationType.Company, level: 1, distanceToTarget: 1 },
      { code: "CHILD", name: "Child", type: OrganizationType.Department, level: 2, distanceToTarget: 0 },
    ],
  };
  const employment = {
    isPrimary: true,
    organization,
    position: { code: "POS", name: "Position" },
    responsibilities: [],
    clientRoles: { "c:alpha": ["reader"], "c:beta": ["hidden"] },
    globalRoles: [],
  };
  await insertPublications({
    ...row,
    document: {
      ...row.document,
      employments: [
        employment,
        {
          ...employment,
          isPrimary: false,
          clientRoles: { "c:beta": ["hidden"] },
          globalRoles: [],
        },
      ],
    },
  });
  const result = await request("/search-dsl", {
    filter: role("reader"),
    paginate: true,
    sort: [{ field: "name", direction: "desc" }],
    select: [
      "mobile",
      "employments.organization.path.code",
      "employments.roles",
      "employments.position.code",
      "employments.position",
      "employments.roles",
      "employments.responsibilities.type.code",
    ],
  });
  expect(result.status).toBe(200);
  expect(result.body.data).toEqual({
    items: [
      {
        mobile: null,
        employments: [
          {
            organization: { path: [{ code: "ROOT" }, { code: "CHILD" }] },
            roles: ["reader"],
            position: { code: "POS", name: "Position" },
            responsibilities: [],
          },
          {
            organization: { path: [{ code: "ROOT" }, { code: "CHILD" }] },
            roles: [],
            position: { code: "POS", name: "Position" },
            responsibilities: [],
          },
        ],
      },
    ],
    total: 1,
    page: 1,
    pageSize: 50,
  });
});

test("Internal selects published custom attribute objects while preserving legacy summaries and query fields", async () => {
  const row = publication(1);
  const legacy = publication(2);
  const organization = {
    code: "DIRECT",
    name: "Direct",
    type: OrganizationType.Department,
    path: [{ code: "DIRECT", name: "Direct", type: OrganizationType.Department, level: 1, distanceToTarget: 0 }],
    customAttributes: { cost_center: 0 },
  };
  await insertPublications([
    {
      ...row,
      document: {
        ...row.document,
        customAttributes: { remote: false, sites: ["second", "first"] },
        employments: [
          {
            isPrimary: true,
            organization,
            position: { code: "POS", name: "Position", customAttributes: { grade: "senior" } },
            responsibilities: [],
            clientRoles: {},
            globalRoles: [],
          },
        ],
      },
    },
    legacy,
  ]);
  const chosen = await request("/search-dsl", {
    select: ["customAttributes", "employments.organization.customAttributes", "employments.position.customAttributes"],
  });
  expect(chosen.status).toBe(200);
  expect(chosen.body.data.items).toEqual([
    {
      customAttributes: { remote: false, sites: ["second", "first"] },
      employments: [
        {
          organization: { customAttributes: { cost_center: 0 } },
          position: { customAttributes: { grade: "senior" } },
        },
      ],
    },
    { employments: [] },
  ]);
  const current = await request("/user-1");
  expect(current.status).toBe(200);
  expect(current.body.data).toMatchObject({
    customAttributes: { remote: false, sites: ["second", "first"] },
    employments: [{ organization, position: { customAttributes: { grade: "senior" } } }],
  });
  const prior = await request("/user-2");
  expect(prior.status).toBe(200);
  expect(prior.body.data).not.toHaveProperty("customAttributes");
  const defaults = await request("/search-dsl", {});
  expect(defaults.body.data.items).toEqual([
    { subjectIdentifier: row.subjectIdentifier, username: "user-1" },
    { subjectIdentifier: legacy.subjectIdentifier, username: "user-2" },
  ]);

  for (const invalid of [
    { select: ["customAttributes.remote"] },
    { select: ["employments.organization.path.customAttributes"] },
    { filter: { field: "customAttributes.remote", op: "eq", value: false } },
    {
      filter: {
        exists: {
          path: "employments",
          where: { field: "organization.customAttributes.cost_center", op: "eq", value: 0 },
        },
      },
    },
    { sort: [{ field: "customAttributes", direction: "asc" }] },
    { sort: [{ field: "customAttributes.remote", direction: "asc" }] },
  ]) {
    const rejected = await request("/search-dsl", invalid);
    expect(rejected.status).toBe(422);
  }
});

function createPublicationFixture() {
  const redis = new Redis(integrationRedis.url, { maxRetriesPerRequest: 0, retryStrategy: () => null });
  const close = integrationRedis.registerClient(redis);
  const logger = { info() {}, warn() {}, error() {} };
  const outboxJobs: UserDocumentOutboxJobPayload[] = [];
  const rebuilds: RebuildUserDocumentJobPayload[] = [];
  const jobProducer = {
    async enqueueOutboxEntries(payloads: UserDocumentOutboxJobPayload[]) {
      outboxJobs.push(...payloads);
      return { enqueued: payloads.length, jobIds: [] };
    },
    async enqueueRebuildJobs(payloads: RebuildUserDocumentJobPayload[]) {
      rebuilds.push(...payloads);
      return { enqueued: payloads.length, jobIds: [] };
    },
  };
  const clock = { nowDate: () => now };
  const uow = createUnitOfWork({
    db: pg.db,
    logger,
    createTxPorts: (db, lifecycle) => ({
      db,
      invalidation: createUserDocumentInvalidation({ db, lifecycle, jobProducer, clock }),
    }),
  });
  const publisher = createSubjectFactsRedisPublisher(redis),
    cache = createSubjectFactsRedisCache(redis);
  const processor = createUserDocumentUpdateProcessor({
    db: pg.db,
    projection: createCurrentUserDocumentProjectionBundle(),
    jobProducer,
    subjectFactsPublisher: publisher,
    subjectAccessRepair: { repairSubject: async () => ({ status: "stable" }) },
    clock,
    logger,
    batchSize: 10,
  });
  async function expandPending() {
    outboxJobs.length = 0;
    const pending = await pg.db
      .select({ outboxId: userDocumentOutboxEntries.id })
      .from(userDocumentOutboxEntries)
      .where(eq(userDocumentOutboxEntries.status, UserDocumentWorkStatus.Pending))
      .orderBy(userDocumentOutboxEntries.id);
    for (const job of pending) await processor.processOutbox(job);
  }
  async function drain() {
    await expandPending();
    for (const job of rebuilds.splice(0)) await processor.process(job);
  }
  async function recoverOutbox() {
    const report = await processor.repairFailedOrStale({ staleBefore: now, limit: 10 });
    expect(report.failed).toBe(0);
    return outboxJobs.splice(0);
  }
  async function preparePendingRebuild() {
    await expandPending();
    const [job] = rebuilds.splice(0);
    if (!job) throw new Error("Expected a pending User Document rebuild");
    const prepared = await processor.prepareRebuild({ targetId: job.userId, version: job.version });
    if (!prepared) throw new Error("Expected a prepared User Document");
    return prepared;
  }
  return { redis, close, uow, publisher, cache, drain, recoverOutbox, preparePendingRebuild, processor };
}

test("source commit, durable Outbox, formal processor, Redis Facts and authenticated HTTP converge to one document", async () => {
  const { close, uow, publisher, cache, drain } = createPublicationFixture();
  const authority = createSubjectAccessAuthorityRepository({ db: pg.db, subjectFactsPublisher: publisher });
  const facts = createSubjectFactsReader({ db: pg.db, cache });
  const subject = publication(1).subjectIdentifier;
  try {
    await uow.transaction(async (tx) => {
      await tx.db
        .insert(users)
        .values({ id: 1, subjectIdentifier: subject, username: "user-1", name: "First published" });
      await tx.invalidation.recordChanges([{ kind: "user", userId: 1 }]);
    });
    const unpublished = await request("/user-1");
    expect(unpublished.status).toBe(404);
    await drain();
    const first = await request("/user-1"),
      firstFacts = await facts.read(subject);
    expect(first.status).toBe(200);
    expect(firstFacts).toMatchObject({ sourceVersion: "1", profile: { name: "First published" } });
    expect(first.body.data.name).toBe(firstFacts?.profile.name);
    await uow.transaction(async (tx) => {
      await tx.db.update(users).set({ name: "Second published" }).where(eq(users.id, 1));
      await tx.invalidation.recordChanges([{ kind: "user", userId: 1 }]);
    });
    const pending = await authority.resolve(subject),
      before = await request("/user-1");
    expect(pending).toEqual({ accountState: "enabled", factsState: "not_current" });
    expect(before.body.data).toEqual(first.body.data);
    await drain();
    const current = await authority.resolve(subject),
      detail = await request("/user-1"),
      matches = await search({ field: "name", op: "eq", value: "Second published" }),
      currentFacts = await facts.read(subject);
    expect(current).toEqual({ accountState: "enabled", factsState: "current" });
    expect(detail.body.data).toEqual(matches.body.data.items[0]);
    expect(currentFacts).toMatchObject({ sourceVersion: "2", profile: { name: "Second published" } });
    expect(detail.body.data.name).toBe(currentFacts?.profile.name);
  } finally {
    await close();
  }
});

const globalRole = "global:reviewer";
const alphaInheritedRoles = ["alpha:approver", "alpha:reader", globalRole];

function createCompositeRolePublicationFixture() {
  const fixture = createPublicationFixture();
  const { subjectIdentifier } = publication(1);
  const inspector = createSubjectFactsRedisInspector(fixture.redis);
  const clientService = createGenericClientCache({
    redis: fixture.redis,
    schema: GenericClientRuntimeDtoSchema,
    source: createGenericClientRepository(pg.db, toGenericClientRuntimeDto),
  });
  const request = createUserRequest(clientService.getClientBySecret);
  const searchPage = (client: string, filter: unknown, page = 1) =>
    request("/search-dsl", { filter, paginate: true, page, pageSize: 1, select: ["employments.roles"] }, client);

  async function readRedisFacts() {
    const [cached] = await inspector.inspectMany([subjectIdentifier]);
    if (cached?.status !== "valid" || cached.record.kind !== "document")
      throw new Error("Expected published Redis Facts");
    return cached.record;
  }

  async function seed() {
    const seededClients = await pg.db
      .insert(clients)
      .values(
        ["alpha", "beta"].map((client) => ({
          clientCode: client,
          clientName: client,
          clientSecret: client,
          extAttributes: {},
        })),
      )
      .returning({ id: clients.id, code: clients.clientCode });
    const clientIds = new Map(seededClients.map(({ id, code }) => [code, id]));
    function clientId(code: string) {
      const id = clientIds.get(code);
      if (id === undefined) throw new Error(`Missing fixture Client ${code}`);
      return id;
    }
    await pg.db.insert(users).values({ id: 1, subjectIdentifier, username: "user-1", name: "Role holder" });
    await pg.db.insert(organizations).values([
      {
        id: 1,
        orgCode: "ORG",
        orgName: "Organization",
        path: "/1",
        level: OrganizationLevel.One,
        orgType: OrganizationType.Department,
      },
      {
        id: 2,
        parentId: 1,
        orgCode: "CHILD",
        orgName: "Child",
        path: "/1/2",
        level: OrganizationLevel.Two,
        orgType: OrganizationType.Department,
      },
    ]);
    await pg.db.insert(organizationClosures).values([
      { ancestorId: 1, descendantId: 1, depth: 0 },
      { ancestorId: 1, descendantId: 2, depth: 1 },
      { ancestorId: 2, descendantId: 2, depth: 0 },
    ]);
    await pg.db.insert(positions).values([
      { id: 1, posCode: "PRIMARY", posName: "Primary" },
      { id: 2, posCode: "SECONDARY", posName: "Secondary" },
    ]);
    const startTime = "2026-10-01";
    await pg.db.insert(employments).values([
      { id: 1, userId: 1, orgId: 2, posId: 1, startTime, isPrimary: true },
      { id: 2, userId: 1, orgId: 1, posId: 2, startTime },
    ]);

    await fixture.uow.transaction(async ({ db, invalidation }) => {
      const alpha = clientId("alpha");
      const beta = clientId("beta");
      const reader = await seedRole(db, { roleCode: "alpha:reader", roleType: RoleType.Client, clientId: alpha });
      const editor = await seedRole(db, { roleCode: "beta:editor", roleType: RoleType.Client, clientId: beta });
      const root = await seedRole(db, {
        roleCode: "beta:root",
        roleType: RoleType.Client,
        clientId: beta,
        roleKind: RoleKind.Composite,
      });
      const bridge = await seedRole(db, {
        roleCode: "beta:bridge",
        roleType: RoleType.Client,
        clientId: beta,
        roleKind: RoleKind.Composite,
      });
      await seedRole(db, {
        roleCode: "beta:ancestor",
        roleType: RoleType.Client,
        clientId: beta,
        roleKind: RoleKind.Composite,
      });
      await seedRole(db, { roleCode: globalRole });
      await seedRole(db, { roleCode: "alpha:approver", roleType: RoleType.Client, clientId: alpha });
      await db.insert(roleInclusions).values({ containerRoleId: root.id, memberRoleId: bridge.id });
      for (const [roleId, targetId] of [
        [reader.id, 1],
        [editor.id, 2],
        [root.id, 1],
      ] as const) {
        await seedRoleAssignment(db, { roleId, targetId, targetType: RoleAssignmentTargetType.Employment });
      }
      await invalidation.recordChanges([{ kind: "user", userId: 1 }]);
    });
  }

  async function setInclusions(container: string, change: "add" | "remove", ...members: string[]) {
    await fixture.uow.transaction(async ({ db, invalidation }) => {
      const rows = await db
        .select()
        .from(roles)
        .where(inArray(roles.roleCode, [container, ...members]));
      const owner = rows.find(({ roleCode }) => roleCode === container);
      if (!owner || rows.length !== members.length + 1) throw new Error("Missing fixture Role");
      const memberIds = rows.filter(({ id }) => id !== owner.id).map(({ id }) => id);
      if (change === "add") {
        await db
          .insert(roleInclusions)
          .values(memberIds.map((memberRoleId) => ({ containerRoleId: owner.id, memberRoleId })));
      } else {
        await db
          .delete(roleInclusions)
          .where(and(eq(roleInclusions.containerRoleId, owner.id), inArray(roleInclusions.memberRoleId, memberIds)));
      }
      await invalidation.recordChanges([{ kind: "role", roleId: owner.id }]);
    });
  }

  async function setBridgeStatus(status: RoleStatus) {
    await fixture.uow.transaction(async ({ db, invalidation }) => {
      const [bridge] = await db.update(roles).set({ status }).where(eq(roles.roleCode, "beta:bridge")).returning();
      if (!bridge) throw new Error("Missing fixture Role");
      await invalidation.recordChanges([{ kind: "role", roleId: bridge.id }]);
    });
  }

  async function updateAssignment(targetType: RoleAssignmentTargetType, change: "assign" | "narrow" | "revoke") {
    await fixture.uow.transaction(async ({ db, invalidation }) => {
      const [root] = await db.select().from(roles).where(eq(roles.roleCode, "beta:root"));
      if (!root) throw new Error("Missing fixture Role");
      const targetId = 1;
      const condition = and(
        eq(roleAssignments.roleId, root.id),
        eq(roleAssignments.targetType, targetType),
        eq(roleAssignments.targetId, targetId),
      );
      if (change === "assign") {
        await seedRoleAssignment(db, { roleId: root.id, targetType, targetId, includeDescendants: true });
      } else if (change === "narrow") {
        await db.update(roleAssignments).set({ includeDescendants: false }).where(condition);
      } else {
        await db.delete(roleAssignments).where(condition);
      }
      await invalidation.recordChanges([{ kind: "role-assignment", targetId, targetType }]);
    });
  }

  async function deleteBridge() {
    await fixture.uow.transaction(async ({ db, invalidation }) => {
      const [bridge] = await db
        .update(roles)
        .set({ isDelete: true })
        .where(eq(roles.roleCode, "beta:bridge"))
        .returning();
      if (!bridge) throw new Error("Missing fixture Role");
      const removed = await db
        .delete(roleInclusions)
        .where(or(eq(roleInclusions.memberRoleId, bridge.id), eq(roleInclusions.containerRoleId, bridge.id)))
        .returning();
      const affected = new Set([bridge.id, ...removed.map(({ containerRoleId }) => containerRoleId)]);
      await invalidation.recordChanges([...affected].map((roleId) => ({ kind: "role", roleId })));
    });
  }

  return {
    ...fixture,
    request,
    searchPage,
    readRedisFacts,
    seed,
    setInclusions,
    setBridgeStatus,
    updateAssignment,
    deleteBridge,
  };
}

test("Changes to nested Roles publish employment-scoped visibility to both authenticated Clients", async () => {
  const { close, drain, request, searchPage, readRedisFacts, seed, setInclusions, setBridgeStatus } =
    createCompositeRolePublicationFixture();
  const visible = [
    {
      client: "alpha",
      own: "alpha:reader",
      hidden: "beta:editor",
      active: [alphaInheritedRoles, []],
      revoked: [["alpha:reader"], []],
    },
    {
      client: "beta",
      own: "beta:editor",
      hidden: "alpha:approver",
      active: [["beta:bridge", "beta:root", globalRole], ["beta:editor"]],
      revoked: [["beta:root"], ["beta:editor"]],
    },
  ];

  try {
    await seed();
    const unpublished = await request("/user-1");
    expect(unpublished.status).toBe(404);
    await drain();
    const baseline = await readRedisFacts();
    await setInclusions("beta:bridge", "add", ...alphaInheritedRoles);
    const beforeAdd = await searchPage("alpha", role(globalRole));
    expect(beforeAdd.body.data.total).toBe(0);
    await drain();
    const published = await readRedisFacts();
    expect(BigInt(published.sourceVersion)).toBeGreaterThan(BigInt(baseline.sourceVersion));
    expect(published.facts.employments.map((employment) => employment.globalRoles)).toEqual([[globalRole], []]);

    for (const { client, own, hidden, active } of visible) {
      const employments = active.map((roles) => ({ roles }));
      const detail = await request("/user-1", undefined, client);
      expect(detail).toMatchObject({ status: 200, body: { data: { employments } } });
      const globalMatch = await searchPage(client, role(globalRole));
      expect(globalMatch.status).toBe(200);
      expect(globalMatch.body.data).toEqual({ items: [{ employments }], total: 1, page: 1, pageSize: 1 });
      const emptyPage = await searchPage(client, role(globalRole), 2);
      expect(emptyPage.body.data).toEqual({ items: [], total: 1, page: 2, pageSize: 1 });
      const ownMatch = await searchPage(client, role(own));
      expect(ownMatch.body.data).toEqual(globalMatch.body.data);
      const hiddenMatch = await searchPage(client, role(hidden));
      expect(hiddenMatch.body.data).toEqual({ items: [], total: 0, page: 1, pageSize: 1 });
      const visibleDespiteHiddenRole = await searchPage(client, { and: [role(globalRole), { not: role(hidden) }] });
      expect(visibleDespiteHiddenRole.body.data).toEqual(globalMatch.body.data);
      const together = await searchPage(client, {
        exists: { path: "employments", where: { field: "roles", op: "containsAll", value: [globalRole, own] } },
      });
      expect(together.body.data.total).toBe(client === "alpha" ? 1 : 0);
    }

    await setBridgeStatus(RoleStatus.Pause);
    const stillPublished = await searchPage("alpha", role(globalRole));
    expect(stillPublished.body.data.total).toBe(1);
    await drain();
    const republished = await readRedisFacts();
    expect(BigInt(republished.sourceVersion)).toBeGreaterThan(BigInt(published.sourceVersion));
    expect(republished.facts.employments.map((employment) => employment.globalRoles)).toEqual([[], []]);

    for (const { client, own, revoked } of visible) {
      const employments = revoked.map((roles) => ({ roles }));
      const detail = await request("/user-1", undefined, client);
      expect(detail).toMatchObject({ status: 200, body: { data: { employments } } });
      const globalMatch = await searchPage(client, role(globalRole));
      expect(globalMatch.body.data).toEqual({ items: [], total: 0, page: 1, pageSize: 1 });
      const ownMatch = await searchPage(client, role(own));
      expect(ownMatch.body.data).toEqual({ items: [{ employments }], total: 1, page: 1, pageSize: 1 });
    }

    await setBridgeStatus(RoleStatus.Enable);
    await drain();
    const restored = await searchPage("alpha", role(globalRole));
    expect(restored.body.data.items).toEqual([{ employments: [{ roles: alphaInheritedRoles }, { roles: [] }] }]);
  } finally {
    await close();
  }
}, 30_000);

test("recovered, replayed and late Role Inclusion work converges to the newer published facts", async () => {
  const {
    close,
    drain,
    recoverOutbox,
    preparePendingRebuild,
    processor,
    searchPage,
    readRedisFacts,
    seed,
    setInclusions,
  } = createCompositeRolePublicationFixture();
  try {
    await seed();
    await setInclusions("beta:bridge", "add", ...alphaInheritedRoles);
    await drain();
    const inherited = await searchPage("alpha", role(globalRole));
    expect(inherited.body.data.items).toEqual([{ employments: [{ roles: alphaInheritedRoles }, { roles: [] }] }]);

    // This rebuild still holds the inherited grants when the later removals commit.
    await setInclusions("beta:bridge", "remove", "alpha:reader");
    const olderDocument = await preparePendingRebuild();
    await setInclusions("beta:bridge", "remove", globalRole, "alpha:approver");
    const [memberRemoval] = await recoverOutbox();
    if (!memberRemoval) throw new Error("Repair did not recover the member removal");
    await setInclusions("beta:root", "remove", "beta:bridge");
    const [rootRemoval] = (await recoverOutbox()).filter(({ outboxId }) => outboxId !== memberRemoval.outboxId);
    if (!rootRemoval) throw new Error("Repair did not recover the root removal");
    await processor.processOutbox(rootRemoval);
    await processor.processOutbox(memberRemoval);
    await drain();
    const afterRemoval = await searchPage("alpha", role(globalRole));
    expect(afterRemoval.body.data.total).toBe(0);
    const independent = await searchPage("alpha", role("alpha:reader"));
    expect(independent.body.data.items).toEqual([{ employments: [{ roles: ["alpha:reader"] }, { roles: [] }] }]);
    const removedFacts = await readRedisFacts();
    const late = await processor.publishPrepared(olderDocument);
    expect(late.status).toBe("stale");
    await processor.processOutbox(rootRemoval);
    await processor.processOutbox(memberRemoval);
    await drain();
    expect(await readRedisFacts()).toEqual(removedFacts);
  } finally {
    await close();
  }
}, 30_000);

test("narrowing and revoking an organization Role Assignment publishes the remaining grants", async () => {
  const { close, drain, searchPage, seed, setInclusions, updateAssignment } = createCompositeRolePublicationFixture();
  try {
    await seed();
    await setInclusions("beta:bridge", "add", ...alphaInheritedRoles);
    await updateAssignment(RoleAssignmentTargetType.Organization, "assign");
    await updateAssignment(RoleAssignmentTargetType.Employment, "revoke");
    await drain();
    const subtree = await searchPage("alpha", role(globalRole));
    expect(subtree.body.data.items).toEqual([
      { employments: [{ roles: alphaInheritedRoles }, { roles: alphaInheritedRoles }] },
    ]);

    await updateAssignment(RoleAssignmentTargetType.Organization, "narrow");
    await drain();
    const narrowed = await searchPage("alpha", role(globalRole));
    expect(narrowed.body.data.items).toEqual([
      { employments: [{ roles: ["alpha:reader"] }, { roles: alphaInheritedRoles }] },
    ]);
    await updateAssignment(RoleAssignmentTargetType.Organization, "revoke");
    await drain();
    const revoked = await searchPage("alpha", role(globalRole));
    expect(revoked.body.data.total).toBe(0);
  } finally {
    await close();
  }
}, 30_000);

test("deleting a nested bridge Role withdraws its published grants and retains alternate paths", async () => {
  const { close, drain, request, searchPage, readRedisFacts, seed, setInclusions, updateAssignment, deleteBridge } =
    createCompositeRolePublicationFixture();
  try {
    await seed();
    await setInclusions("beta:bridge", "add", ...alphaInheritedRoles);
    await setInclusions("beta:root", "remove", "beta:bridge");
    await setInclusions("beta:root", "add", "beta:ancestor");
    await setInclusions("beta:ancestor", "add", "beta:bridge", "alpha:approver");
    await updateAssignment(RoleAssignmentTargetType.Organization, "assign");
    await updateAssignment(RoleAssignmentTargetType.Employment, "revoke");
    await drain();
    const beforeDeletion = await searchPage("alpha", role(globalRole));
    expect(beforeDeletion.body.data.items).toEqual([
      { employments: [{ roles: alphaInheritedRoles }, { roles: alphaInheritedRoles }] },
    ]);
    const factsBeforeDeletion = await readRedisFacts();

    await deleteBridge();
    const whilePending = await searchPage("alpha", role(globalRole));
    expect(whilePending.body.data).toEqual(beforeDeletion.body.data);
    await drain();

    const afterDeletion = await searchPage("alpha", role(globalRole));
    expect(afterDeletion.body.data.total).toBe(0);
    const throughAlternatePath = await searchPage("alpha", role("alpha:approver"));
    expect(throughAlternatePath.body.data.items).toEqual([
      { employments: [{ roles: ["alpha:approver", "alpha:reader"] }, { roles: ["alpha:approver"] }] },
    ]);
    const beta = await request("/user-1", undefined, "beta");
    expect(beta).toMatchObject({
      status: 200,
      body: {
        data: {
          employments: [
            { roles: ["beta:ancestor", "beta:root"] },
            { roles: ["beta:ancestor", "beta:editor", "beta:root"] },
          ],
        },
      },
    });
    const factsAfterDeletion = await readRedisFacts();
    expect(BigInt(factsAfterDeletion.sourceVersion)).toBeGreaterThan(BigInt(factsBeforeDeletion.sourceVersion));
    expect(factsAfterDeletion.facts.employments.map(({ globalRoles }) => globalRoles)).toEqual([[], []]);
  } finally {
    await close();
  }
}, 30_000);

test("authenticated Client controls both role matching and detail serialization", async () => {
  const row = publication(1);
  const organization = {
    code: "ORG",
    name: "Organization",
    type: OrganizationType.Department,
    path: [
      {
        code: "ORG",
        name: "Organization",
        type: OrganizationType.Department,
        level: OrganizationLevel.One,
        distanceToTarget: 0,
      },
    ],
  };
  const document = {
    ...row.document,
    employments: [
      {
        isPrimary: true,
        organization,
        position: { code: "POS", name: "Position" },
        responsibilities: [],
        clientRoles: { "c:alpha": ["beta-looking"], "c:beta": ["alpha-looking"] },
        globalRoles: ["global:reviewer"],
      },
    ],
  };
  await insertPublications({ ...row, document });
  const shared = await request("/search-dsl", { paginate: true, filter: role("global:reviewer") });
  expect(shared.status).toBe(200);
  expect(shared.body.data.total).toBe(1);
  const own = await search(role("beta-looking"), "alpha");
  const other = await search(role("alpha-looking"), "alpha");
  const detail = await request("/user-1", undefined, "alpha", "beta");
  expect(own.status).toBe(200);
  expect(own.body.data.items).toHaveLength(1);
  expect(other.body.data.items).toEqual([]);
  expect(detail.body.data).toEqual(own.body.data.items[0]);
  expect(detail.body.data.employments[0].roles).toEqual(["beta-looking", "global:reviewer"]);
  expect(JSON.stringify(detail.body)).not.toContain("clientRoles");
  expect(JSON.stringify(detail.body)).not.toContain("globalRoles");
  expect(JSON.stringify(detail.body)).not.toContain("sourceVersion");
  const opposite = await request("/user-1", undefined, "beta");
  expect(opposite.body.data.employments[0].roles).toEqual(["alpha-looking", "global:reviewer"]);
  const control = await request("/search-dsl", { filter: role("alpha-looking"), clientCode: "beta" });
  const internal = await search({
    exists: { path: "employments", where: { field: "clientAuthorizations.clientCode", op: "eq", value: "beta" } },
  });
  expect(control.status).toBe(422);
  expect(internal.status).toBe(422);
  for (const { secret, visible } of [
    { secret: "alpha", visible: "beta-looking" },
    { secret: "beta", visible: "alpha-looking" },
  ]) {
    const hidden = await request(
      "/search-dsl",
      {
        paginate: true,
        filter: role(secret === "alpha" ? "alpha-looking" : "beta-looking"),
        select: ["employments.roles"],
      },
      secret,
    );
    expect(hidden.status).toBe(200);
    expect(hidden.body.data).toEqual({ items: [], total: 0, page: 1, pageSize: 50 });
    const combined = await request(
      "/search-dsl",
      {
        paginate: true,
        filter: {
          and: [
            role(visible),
            role("global:reviewer"),
            { not: role(secret === "alpha" ? "alpha-looking" : "beta-looking") },
            { or: [role(visible), { field: "username", op: "eq", value: "absent" }] },
          ],
        },
        select: ["employments.roles"],
      },
      secret,
    );
    expect(combined.status).toBe(200);
    expect(combined.body.data).toEqual({
      items: [{ employments: [{ roles: [visible, "global:reviewer"] }] }],
      total: 1,
      page: 1,
      pageSize: 50,
    });
  }
});

test("details and search share complete published facts across account statuses and nullable fields", async () => {
  await insertPublications([
    publication(1, UserStatus.Enable),
    publication(2, UserStatus.Pause),
    publication(3, UserStatus.Disable),
  ]);
  const result = await search({
    field: "status",
    op: "in",
    value: [UserStatus.Enable, UserStatus.Pause, UserStatus.Disable],
  });
  expect(result.status).toBe(200);
  expect(result.body.data.items.map((row: { username: string }) => row.username)).toEqual([
    "user-1",
    "user-2",
    "user-3",
  ]);
  for (const id of [1, 2, 3]) {
    const detail = await request(`/user-${id}`);
    expect(detail.body.data).toEqual(result.body.data.items[id - 1]);
    expect(detail.body.data.mobile).toBeNull();
    expect(detail.body.data.wxId).toBeNull();
  }
  const empty = await search({ field: "username", op: "eq", value: "absent" });
  expect(empty.body.data.items).toEqual([]);
});

test("missing, tombstone and obsolete schema are absent; duplicate published usernames fail closed", async () => {
  await insertPublications([
    { ...publication(1), document: null },
    { ...publication(2), schemaVersion: 1 },
  ]);
  for (const name of ["absent", "user-1", "user-2"]) {
    const absent = await request(`/${name}`);
    expect(absent.status).toBe(404);
  }
  const first = publication(3),
    second = publication(4);
  await insertPublications([first, { ...second, document: { ...second.document, username: "user-3" } }]);
  const duplicate = await request("/user-3");
  expect(duplicate.status).toBe(503);
  expect(duplicate.body).toMatchObject({ code: "USER_SEARCH_UNAVAILABLE", data: null });
});

test("whole employment selection trusts nested data while detail validates the full row", async () => {
  const log: string[] = [];
  const request = createUserRequest(undefined, pino({}, { write: (line) => log.push(line) }));
  await insertPublications([publication(1), publication(2)]);
  await pg.sql`UPDATE user_document SET
    public_employments='[{"organization":false}]', employment_roles='{"global":[[]],"clients":{}}'
    WHERE user_id=2`;
  const whole = await request("/search-dsl", { select: ["employments"] });
  const partial = await request("/search-dsl", { select: ["employments.organization.code"] });
  const detail = await request("/user-2");
  expect(whole.status).toBe(200);
  expect(whole.body.data.items[1]).toEqual({ employments: [{ organization: false, roles: [] }] });
  expect(partial.status).toBe(503);
  expect(partial.body.data).toBeNull();
  expect(detail.status).toBe(503);
  const failures = log.map((line) => JSON.parse(line)).filter(({ event }) => event === "api.error.handled");
  expect(failures).toHaveLength(2);
  for (const [index, path] of ["employments", "document"].entries()) {
    expect(failures[index]).toMatchObject({
      requestId: expect.any(String),
      err: {
        diagnostic: { failureStage: "integrity", documentId: 2, failurePath: path },
      },
    });
  }
  expect(JSON.stringify(failures)).not.toContain("ZodError:");
});

test("returns exactly 500 complete documents in internal ID order and rejects the 501st", async () => {
  await insertPublications(Array.from({ length: 501 }, (_, i) => publication(501 - i)));
  const exact = await search({ field: "username", op: "ne", value: "user-501" });
  // The language exposes binary not rather than a separate inequality operator.
  expect(exact.status).toBe(422);
  const bounded = await search({ not: { field: "username", op: "eq", value: "user-501" } });
  expect(bounded.status).toBe(200);
  expect(bounded.body.data.items.map((row: { username: string }) => row.username)).toEqual(
    Array.from({ length: 500 }, (_, i) => `user-${i + 1}`),
  );
  expect(bounded.body.data).toMatchObject({ total: 500, page: null, pageSize: null });
  const excess = await request("/search-dsl", {});
  expect(excess.status).toBe(422);
  expect(excess.body).toMatchObject({ code: "USER_SEARCH_RESULT_TOO_LARGE", data: null });
});

test("real PostgreSQL timeouts are sanitized for search and detail", async () => {
  await insertPublications(publication(1));
  const locked = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const transaction = pg.sql.begin(async (tx) => {
    await tx`LOCK TABLE user_document IN ACCESS EXCLUSIVE MODE`;
    locked.resolve();
    await release.promise;
  });
  try {
    await Promise.race([locked.promise, transaction]);
    const results = await Promise.all([
      search({ field: "username", op: "eq", value: "user-1" }),
      request("/search-dsl", { paginate: true }),
      request("/search-dsl", { paginate: true, page: Number.MAX_SAFE_INTEGER, pageSize: 1 }),
      request("/user-1"),
    ]);
    for (const result of results) {
      expect(result.status).toBe(503);
      expect(result.body).toMatchObject({ code: "USER_SEARCH_UNAVAILABLE", data: null });
      expect(JSON.stringify(result.body)).not.toContain("statement timeout");
    }
  } finally {
    release.resolve();
    await transaction;
  }
}, 15_000);

test("missing and invalid Client credentials cannot query the published directory", async () => {
  for (const secret of ["", "invalid"]) {
    const result = await request("/user-1", undefined, secret);
    expect(result.status).toBe(401);
  }
});

async function insertPublications(
  input:
    | (Omit<PublishedUserDocument, "schemaVersion"> & { schemaVersion: number })
    | Array<Omit<PublishedUserDocument, "schemaVersion"> & { schemaVersion: number }>,
) {
  const rows = (Array.isArray(input) ? input : [input]).map((row) => ({
    ...userDocumentPublicationValues({ ...row, schemaVersion: USER_DOCUMENT_SCHEMA_VERSION }),
    schemaVersion: row.schemaVersion,
  }));
  await pg.db.insert(userDocuments).values(rows);
}

function publication(id: number, status = UserStatus.Enable) {
  const subjectIdentifier = `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`;
  return {
    userId: id,
    subjectIdentifier,
    schemaVersion: USER_DOCUMENT_SCHEMA_VERSION,
    sourceVersion: "1",
    publishedAt: now,
    document: {
      subjectIdentifier,
      username: `user-${id}`,
      name: `User ${id}`,
      mobile: null,
      wxId: null,
      userType: UserType.Formal,
      status,
      employments: [],
    },
  };
}
function role(code: string) {
  return { exists: { path: "employments", where: { field: "roles", op: "containsAny", value: [code] } } };
}
function createUserRequest(getClientBySecret = getFixtureClientBySecret, logger = pino({ enabled: false })) {
  const search = createUserDocumentSearchService({ documentRepository: createUserDocumentSearchRepository(query.db) });
  const handlers = createUserHandlers({
    registerPurveyorContact: { execute: async () => true },
    userDocumentSearch: search,
    internalUserDocumentQuery: createInternalUserDocumentQueryService({
      documentRepository: createInternalUserDocumentQueryRepository(query.db),
    }),
  });
  const app = createApp(appConfig, {
    env: { NODE_ENV: "test" },
    logger,
    routes: { "./src/routes/internal/user/user.index.ts": { default: createUserRoute(handlers) } },
    middlewares: {
      "./src/routes/internal/_middleware.ts": {
        default: createInternalMiddlewares({
          internalAuthenticationHandler: createInternalAuthenticationHandler({ getClientBySecret }),
        }),
      },
    },
  });
  return async (path: string, body?: unknown, secret = "alpha", claimedClient = secret) => {
    const headers: Record<string, string> = { "content-type": "application/json", Client: claimedClient };
    if (secret) headers.apikey = secret;
    const response = await app.request(`http://localhost/internal/users${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
}
async function getFixtureClientBySecret(secret: string): Promise<GenericClientRuntimeDto | null> {
  if (!["alpha", "beta"].includes(secret)) return null;
  return {
    id: secret === "alpha" ? 1 : 2,
    clientCode: secret,
    clientName: secret,
    clientSecret: secret,
    status: ClientStatus.Enable,
    isDelete: false,
    description: null,
    extAttributes: {},
    url: null,
    createTime: now,
    updateTime: now,
  };
}
async function search(filter: unknown, secret = "alpha") {
  return await request("/search-dsl", { filter, select: Object.keys(UserDocumentSchema.shape) }, secret);
}
