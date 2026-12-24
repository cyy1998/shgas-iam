import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { GenericClientRuntimeDto } from "@backend/directory/domain/client";
import { OrganizationCreateDtoSchema } from "@backend/directory/domain/organization";
import { createOrganizationRecords, type OrganizationRecords } from "@backend/directory/organization/internal/records";
import { createInternalOrganizationCommands } from "@backend/directory/organization/internal-commands";
import { hasEnabledOrganizationByCode } from "@backend/directory/organization/internal-queries";
import { createOrganizationDocumentQuery } from "@backend/documents/core/organization";
import { type DocumentQueue, documentQueues } from "@backend/documents/jobs";
import { createOrganizationDocumentRecorder } from "@backend/documents/jobs/documents/organization";
import { createUserDocumentRecorder } from "@backend/documents/jobs/documents/user";
import { createSourceUnitOfWork } from "@backend/platform/db";
import { createAuditRepository } from "@backend/platform/db/audit";
import {
  auditLogs,
  organizationClosures,
  organizationDocuments,
  organizationResponsibilityAssignments,
  organizations,
} from "@backend/platform/db/schema/public";
import type { DrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { createDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import {
  seedDefaultOrganizationResponsibilityTypes,
  seedEmployment,
  seedOrganization,
  seedPosition,
  seedUser,
} from "@backend/platform/db/testing/seed";
import createApp from "@backend/platform/http/core/create-app";
import { createAuditLogWriter } from "@backend/platform/runtime/audit";
import { createInternalAuthenticationHandler } from "@backend/surfaces/integration/middlewares/internal-client-authentication";
import { createOrganizationHandlers } from "@backend/surfaces/integration/routes/internal/organization/organization.handlers";
import { createOrganizationRoute } from "@backend/surfaces/integration/routes/internal/organization/organization.index";
import { createInternalHttpConfig } from "@backend/surfaces/integration/testing/internal-http.config";
import {
  ClientStatus,
  OrganizationDocumentSchema,
  OrganizationResponsibilityAssignmentCardinality,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationStatus,
  OrganizationType,
} from "@iam/contracts-core";
import { eq } from "drizzle-orm";
import pino from "pino";
import { drainDocuments, getDocumentQueue, resetDocumentQueue } from "../../support/document-queue";

const now = new Date("2026-09-22T00:00:00.000Z");
const internalClient: GenericClientRuntimeDto = {
  id: 1,
  clientCode: "organization-contract",
  clientName: "Organization Contract",
  clientSecret: "organization-contract-secret",
  status: ClientStatus.Enable,
  isDelete: false,
  description: null,
  extAttributes: {},
  url: null,
  createTime: now,
  updateTime: now,
};

let harness: DrizzlePostgresTestHarness;
let boss: DocumentQueue;
let app: ReturnType<typeof createOrganizationApp>;

beforeAll(async () => {
  harness = await createDrizzlePostgresTestHarness();
  boss = await getDocumentQueue(harness.db);
  app = createOrganizationApp();
});

beforeEach(async () => {
  await harness.reset();
  await resetDocumentQueue(harness.db);
  await seedDefaultOrganizationResponsibilityTypes(harness.db);
  await seedOrganization(harness.db, { orgCode: "GY", orgName: "供应商根组织", orgType: OrganizationType.Company });
});

afterAll(async () => {
  await harness?.close();
});

interface OrganizationAppOptions {
  hideOccupiedCodeInTransaction?: string;
  decorateRepository?: (repository: OrganizationRecords) => OrganizationRecords;
  afterRecordOrganizationChanges?: () => void;
}

function createWriteServices(options: OrganizationAppOptions = {}) {
  const auditLogWriter = createAuditLogWriter({ sourceApp: "iam", auditRepository: createAuditRepository(harness.db) });
  const clock = { nowDate: () => now };
  const recordOrganization = createOrganizationDocumentRecorder({ boss, clock });
  const organizationService = {
    hasEnabledOrganizationByCode: (code: string) => hasEnabledOrganizationByCode(harness.db, code),
    ...createInternalOrganizationCommands(
      {
        uow: createSourceUnitOfWork(harness.db, { warn() {} }),
        async recordOrganizationDocumentChanges(tx, changes) {
          await recordOrganization(tx, changes);
          options.afterRecordOrganizationChanges?.();
        },
        recordUserDocumentChanges: createUserDocumentRecorder({ boss, clock }),
      },
      (db) => {
        const repository = createOrganizationRecords(db);
        const checked = options.hideOccupiedCodeInTransaction
          ? {
              ...repository,
              findOrganizationIdByCode: async (orgCode: string) =>
                orgCode === options.hideOccupiedCodeInTransaction
                  ? null
                  : await repository.findOrganizationIdByCode(orgCode),
            }
          : repository;
        return options.decorateRepository?.(checked) ?? checked;
      },
    ),
  };
  return { organizationService, auditLogWriter };
}

function createOrganizationApp(options?: OrganizationAppOptions) {
  const { organizationService, auditLogWriter } = createWriteServices(options);
  const handlers = createOrganizationHandlers({
    auditLogWriter,
    organizationService,
    organizationDocument: createOrganizationDocumentQuery(harness.db),
  });
  return createApp(
    createInternalHttpConfig(createOrganizationRoute(handlers), [
      createInternalAuthenticationHandler({
        getClientBySecret: async (secret) => (secret === internalClient.clientSecret ? internalClient : null),
      }),
    ]),
    {
      logger: pino({ enabled: false }),
    },
  );
}

async function request(method: "GET" | "POST" | "PUT", path: string, body?: unknown, options?: OrganizationAppOptions) {
  const response = await (options ? createOrganizationApp(options) : app).request(`/internal/organizations${path}`, {
    method,
    headers: {
      apikey: internalClient.clientSecret,
      Client: internalClient.clientCode,
      "content-type": "application/json",
    },
    body: JSON.stringify(
      path === "/search-dsl" ? { ...Object(body), select: Object.keys(OrganizationDocumentSchema.shape) } : body,
    ),
  });
  return { status: response.status, body: await response.json() };
}

async function attachCrossTreeResponsibility(orgCode: string, status: OrganizationResponsibilityAssignmentStatus) {
  const [target] = await harness.db.select().from(organizations).where(eq(organizations.orgCode, orgCode));
  if (!target) throw new Error("Missing responsibility target");
  const holderOrganization = await seedOrganization(harness.db, {
    orgCode: "HOLDER",
    orgName: "Independent holder tree",
    orgType: OrganizationType.Company,
  });
  const holder = await seedUser(harness.db, { username: "holder", name: "Holder" });
  const position = await seedPosition(harness.db, { posName: "Holder" });
  const employment = await seedEmployment(harness.db, {
    userId: holder.id,
    orgId: holderOrganization.id,
    posId: position.id,
    startTime: "2026-08-01",
  });
  await harness.db.insert(organizationResponsibilityAssignments).values({
    employmentId: employment.id,
    targetOrganizationId: target.id,
    typeCode: "supervising",
    openCardinality:
      status === OrganizationResponsibilityAssignmentStatus.Disable
        ? null
        : OrganizationResponsibilityAssignmentCardinality.Multiple,
    status,
    startTime: now,
    endTime: status === OrganizationResponsibilityAssignmentStatus.Disable ? new Date(now.getTime() + 1) : null,
  });
}

async function organizationWriteState() {
  return {
    organizations: await harness.db.select().from(organizations).orderBy(organizations.id),
    audits: await harness.db.select().from(auditLogs).orderBy(auditLogs.id),
    userChanges: await boss.findJobs(documentQueues.user.expand, { queued: true }),
    organizationChanges: [
      ...(await boss.findJobs(documentQueues.organization.expand, { queued: true })),
      ...(await boss.findJobs(documentQueues.organization.rebuild, { queued: true })),
    ],
    documents: await harness.db.select().from(organizationDocuments).orderBy(organizationDocuments.organizationId),
  };
}

async function reassignCode(mode: "replace" | "rename-only") {
  const { organizationService } = createWriteServices();
  await organizationService.updateOrganization("A", { orgCode: "B" });
  if (mode === "replace") {
    await organizationService.setOrganization(
      OrganizationCreateDtoSchema.parse({
        orgCode: "A",
        orgName: "Replacement",
        orgType: OrganizationType.Company,
      }),
    );
    await organizationService.setOrganization(
      OrganizationCreateDtoSchema.parse({
        orgCode: "A-CHILD",
        orgName: "Replacement child",
        orgType: OrganizationType.Department,
        parentCode: "A",
      }),
    );
  }
}

describe("Internal Organization HTTP writes with production PostgreSQL", () => {
  test.each([
    { assignmentStatus: OrganizationResponsibilityAssignmentStatus.Enable, status: OrganizationStatus.Pause },
    { assignmentStatus: OrganizationResponsibilityAssignmentStatus.Enable, status: OrganizationStatus.Disable },
    { assignmentStatus: OrganizationResponsibilityAssignmentStatus.Pause, status: OrganizationStatus.Pause },
    { assignmentStatus: OrganizationResponsibilityAssignmentStatus.Pause, status: OrganizationStatus.Disable },
  ])("rejects status $status with an Open responsibility in state $assignmentStatus atomically", async (input) => {
    await request("POST", "/purveyors", { orgCode: "TARGET", orgName: "Target" });
    await attachCrossTreeResponsibility("TARGET", input.assignmentStatus);
    const before = await organizationWriteState();
    const result = await request("PUT", "/TARGET", { status: input.status, orgName: "Must roll back" });
    const after = await organizationWriteState();
    expect(result).toMatchObject({ status: 409, body: { code: "ORG.HAS_OPEN_RESPONSIBILITY_ASSIGNMENT" } });
    expect(after).toEqual(before);
  });

  test("also blocks an ancestor whose descendant has an Open responsibility", async () => {
    await request("POST", "/purveyors", { orgCode: "TARGET", orgName: "Target" });
    await attachCrossTreeResponsibility("TARGET", OrganizationResponsibilityAssignmentStatus.Pause);
    const before = await organizationWriteState();
    const result = await request("PUT", "/GY", { status: OrganizationStatus.Disable });
    const after = await organizationWriteState();
    expect(result.status).toBe(409);
    expect(after).toEqual(before);
  });

  test.each([OrganizationStatus.Pause, OrganizationStatus.Disable])(
    "allows status %s when no Open responsibility targets the organization",
    async (status) => {
      await request("POST", "/purveyors", { orgCode: "TARGET", orgName: "Target" });
      await attachCrossTreeResponsibility("TARGET", OrganizationResponsibilityAssignmentStatus.Disable);
      const before = await organizationWriteState();
      const result = await request("PUT", "/TARGET", { status });
      const after = await organizationWriteState();
      expect(result).toMatchObject({ status: 200, body: { data: true } });
      expect(after.organizations.find(({ orgCode }) => orgCode === "TARGET")).toMatchObject({ status });
      expect(after.userChanges).toHaveLength(before.userChanges.length + 1);
      expect(after.organizationChanges).toHaveLength(before.organizationChanges.length + 1);
    },
  );

  test("keeps legal name and Enable updates available for an Open responsibility target", async () => {
    await request("POST", "/purveyors", { orgCode: "TARGET", orgName: "Target" });
    await attachCrossTreeResponsibility("TARGET", OrganizationResponsibilityAssignmentStatus.Enable);
    const renamed = await request("PUT", "/TARGET", { orgName: "Updated target" });
    const enabled = await request("PUT", "/TARGET", { status: OrganizationStatus.Enable });
    const after = await organizationWriteState();
    expect(renamed).toMatchObject({ status: 200, body: { data: true } });
    expect(enabled).toMatchObject({ status: 200, body: { data: true } });
    expect(after.organizations.find(({ orgCode }) => orgCode === "TARGET")).toMatchObject({
      orgName: "Updated target",
      status: OrganizationStatus.Enable,
    });
  });

  test("checks the actual updated organization after a concurrent code reassignment", async () => {
    await request("POST", "/purveyors", { orgCode: "A", orgName: "Original" });
    const prechecked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const pending = request(
      "PUT",
      "/A",
      { status: OrganizationStatus.Pause },
      {
        decorateRepository: (repository) => ({
          ...repository,
          async updateOrganizationByCodeReturningId(code, patch) {
            prechecked.resolve();
            await release.promise;
            return await repository.updateOrganizationByCodeReturningId(code, patch);
          },
        }),
      },
    );
    let before: Awaited<ReturnType<typeof organizationWriteState>> | undefined;
    try {
      await Promise.race([prechecked.promise, pending]);
      await reassignCode("replace");
      await attachCrossTreeResponsibility("A", OrganizationResponsibilityAssignmentStatus.Enable);
      before = await organizationWriteState();
    } finally {
      release.resolve();
      await pending;
    }
    const result = await pending;
    const after = await organizationWriteState();
    expect(result.status).toBe(409);
    expect(after).toEqual(before);
  }, 20_000);

  test("publishes the actual updated organization and its descendants after a concurrent code reassignment", async () => {
    await request("POST", "/purveyors", { orgCode: "A", orgName: "Original" });
    await drainDocuments(harness.db, "organization");
    const [original] = await harness.db.select().from(organizations).where(eq(organizations.orgCode, "A"));
    if (!original) throw new Error("Missing original organization");
    const prechecked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const pending = request(
      "PUT",
      "/A",
      { orgName: "Actual updated name" },
      {
        decorateRepository: (repository) => ({
          ...repository,
          async updateOrganizationByCodeReturningId(code, patch) {
            prechecked.resolve();
            await release.promise;
            return await repository.updateOrganizationByCodeReturningId(code, patch);
          },
        }),
      },
    );
    let userSourcesBefore: string[] = [];
    try {
      await Promise.race([prechecked.promise, pending]);
      await reassignCode("replace");
      await drainDocuments(harness.db, "organization");
      const publishedBefore = await request("POST", "/search-dsl", {
        filter: { field: "code", op: "in", value: ["A", "A-CHILD"] },
      });
      expect(publishedBefore).toMatchObject({
        body: {
          data: {
            items: [
              { code: "A", name: "Replacement" },
              { code: "A-CHILD", path: [{ code: "A", name: "Replacement" }, { code: "A-CHILD" }] },
            ],
          },
        },
      });
      userSourcesBefore = (await organizationWriteState()).userChanges.map(({ id }) => id);
    } finally {
      release.resolve();
      await pending;
    }
    const updated = await pending;
    expect(updated).toMatchObject({ status: 200, body: { data: true } });
    const [actualTarget] = await harness.db.select().from(organizations).where(eq(organizations.orgCode, "A"));
    expect(actualTarget).toMatchObject({ orgName: "Actual updated name" });
    expect(actualTarget?.id).not.toBe(original.id);
    const userSources = (await organizationWriteState()).userChanges;
    expect(userSources.filter(({ id }) => !userSourcesBefore.includes(id))).toMatchObject([
      { data: { change: { kind: "organization", organizationId: actualTarget!.id } } },
    ]);
    await drainDocuments(harness.db, "organization");
    const publishedAfter = await request("POST", "/search-dsl", {
      filter: { field: "code", op: "in", value: ["A", "A-CHILD"] },
    });
    expect(publishedAfter).toMatchObject({
      status: 200,
      body: {
        data: {
          items: [
            { code: "A", name: "Actual updated name" },
            {
              code: "A-CHILD",
              path: [{ code: "A", name: "Actual updated name" }, { code: "A-CHILD" }],
            },
          ],
        },
      },
    });
    const [retainedOriginal] = await harness.db.select().from(organizations).where(eq(organizations.id, original.id));
    expect(retainedOriginal).toMatchObject({ orgCode: "B", orgName: "Original" });
  }, 20_000);

  test("keeps a successful zero-row Internal update from registering phantom search work after a concurrent writer renames its code", async () => {
    await request("POST", "/purveyors", { orgCode: "A", orgName: "Original" });
    await drainDocuments(harness.db, "organization");
    const prechecked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const pending = request(
      "PUT",
      "/A",
      { orgName: "No actual target" },
      {
        decorateRepository: (repository) => ({
          ...repository,
          async updateOrganizationByCodeReturningId(code, patch) {
            prechecked.resolve();
            await release.promise;
            return await repository.updateOrganizationByCodeReturningId(code, patch);
          },
        }),
      },
    );
    let committed: Awaited<ReturnType<typeof organizationWriteState>>;
    try {
      await Promise.race([prechecked.promise, pending]);
      await reassignCode("rename-only");
      await drainDocuments(harness.db, "organization");
      committed = await organizationWriteState();
    } finally {
      release.resolve();
      await pending;
    }
    const result = await pending;
    expect(result).toMatchObject({ status: 200, body: { data: true } });
    expect(await organizationWriteState()).toEqual(committed);
    expect((await drainDocuments(harness.db, "organization")).organization).toEqual([]);
    const retained = await request("POST", "/search-dsl", {
      filter: { field: "code", op: "eq", value: "B" },
    });
    expect(retained).toMatchObject({
      status: 200,
      body: { data: { items: [{ code: "B", name: "Original" }] } },
    });
  }, 20_000);

  test("publishes a registered supplier with its complete path after the source commit", async () => {
    const created = await request("POST", "/purveyors", { orgCode: "SUPPLIER", orgName: "Supplier" });
    expect(created).toMatchObject({ status: 200, body: { data: true } });
    const beforePublication = await request("POST", "/search-dsl", {
      filter: { field: "code", op: "eq", value: "SUPPLIER" },
    });
    expect(beforePublication).toMatchObject({ status: 200, body: { data: { items: [] } } });
    await drainDocuments(harness.db, "organization");
    const published = await request("POST", "/search-dsl", {
      filter: { field: "code", op: "eq", value: "SUPPLIER" },
    });
    expect(published).toMatchObject({
      status: 200,
      body: {
        data: {
          items: [
            {
              code: "SUPPLIER",
              name: "Supplier",
              type: OrganizationType.External,
              status: OrganizationStatus.Enable,
              level: 2,
              isVirtual: true,
              isEntity: false,
              path: [
                { code: "GY", name: "供应商根组织", type: OrganizationType.Company, level: 1, distanceToTarget: 1 },
                { code: "SUPPLIER", name: "Supplier", type: OrganizationType.External, level: 2, distanceToTarget: 0 },
              ],
            },
          ],
        },
      },
    });
  });
  test("returns the same published Organization in detail and search without falling back to source-only facts", async () => {
    await seedOrganization(harness.db, { orgCode: "PAUSED", status: OrganizationStatus.Pause });
    await seedOrganization(harness.db, { orgCode: "DISABLED", status: OrganizationStatus.Disable });
    await seedOrganization(harness.db, { orgCode: "DELETED", isDelete: true });
    const dsl = await request("POST", "/search-dsl", { filter: { field: "code", op: "eq", value: "GY" } });
    expect(dsl).toMatchObject({ status: 200, body: { data: { items: [] } } });
    for (const orgCode of ["GY", "PAUSED", "DISABLED", "DELETED"]) {
      const response = await request("GET", `/${orgCode}`);
      expect(response.status).toBe(404);
    }
    await request("PUT", "/GY", { orgName: "Published root" });
    await drainDocuments(harness.db, "organization");
    const detail = await request("GET", "/GY");
    const published = detail.body;
    const search = await request("POST", "/search-dsl", {
      filter: { field: "code", op: "eq", value: "GY" },
    });
    expect(detail.status).toBe(200);
    expect(published.data).toEqual(search.body.data.items[0]);
    expect(published.data).toMatchObject({ code: "GY", name: "Published root" });
    await request("PUT", "/GY", { orgName: "Unpublished root" });
    const retained = await request("GET", "/GY");
    const retainedBody = retained.body;
    expect(retained.status).toBe(200);
    expect(retainedBody.data).toEqual(published.data);
  });

  test("normalizes a purveyor before the first code lookup and persists it once", async () => {
    const input = { orgCode: "  SUPPLIER  ", orgName: "  供应商  " };
    const created = await request("POST", "/purveyors", input);
    expect(created).toMatchObject({ status: 200, body: { data: true } });

    const repeated = await request("POST", "/purveyors", input);
    expect(repeated).toMatchObject({ status: 200, body: { data: true } });

    const persisted = await harness.db.select().from(organizations);
    expect(persisted.filter((row) => row.orgCode === "SUPPLIER")).toMatchObject([
      { orgCode: "SUPPLIER", orgName: "供应商" },
    ]);
    const audits = await harness.db.select().from(auditLogs);
    expect(audits).toMatchObject([{ action: "internal.purveyor.register", targetCode: "SUPPLIER" }]);
  });

  test("publishes status and mixed ancestor patches", async () => {
    const created = await request("POST", "/purveyors", { orgCode: "CHILD", orgName: "Child" });
    expect(created.status).toBe(200);
    await drainDocuments(harness.db, "organization");
    const changed = await request("PUT", "/GY", {
      orgCode: "RENAMED",
      orgName: "Renamed supplier",
      orgType: OrganizationType.Department,
      status: OrganizationStatus.Pause,
    });
    expect(changed).toMatchObject({ status: 200, body: { data: true } });
    const stale = await request("POST", "/search-dsl", {
      filter: { field: "code", op: "eq", value: "CHILD" },
    });
    expect(stale).toMatchObject({
      status: 200,
      body: { data: { items: [{ status: OrganizationStatus.Enable }] } },
    });
    await drainDocuments(harness.db, "organization");
    const published = await request("POST", "/search-dsl", {
      filter: { field: "code", op: "in", value: ["RENAMED", "CHILD"] },
    });
    expect(published).toMatchObject({
      status: 200,
      body: {
        data: {
          items: [
            {
              code: "RENAMED",
              name: "Renamed supplier",
              type: OrganizationType.Department,
              status: OrganizationStatus.Pause,
            },
            {
              code: "CHILD",
              level: 2,
              path: [
                {
                  code: "RENAMED",
                  name: "Renamed supplier",
                  type: OrganizationType.Department,
                  level: 1,
                  distanceToTarget: 1,
                },
                { code: "CHILD", level: 2, distanceToTarget: 0 },
              ],
            },
          ],
        },
      },
    });
  });

  test("registers an explicitly written same-value patch that overwrites a concurrent update", async () => {
    await request("POST", "/purveyors", { orgCode: "SUPPLIER", orgName: "Original" });
    await drainDocuments(harness.db, "organization");
    const prechecked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const pending = request(
      "PUT",
      "/SUPPLIER",
      { orgName: "Original" },
      {
        decorateRepository: (repository) => ({
          ...repository,
          async updateOrganizationByCodeReturningId(code, patch) {
            prechecked.resolve();
            await release.promise;
            return await repository.updateOrganizationByCodeReturningId(code, patch);
          },
        }),
      },
    );
    await Promise.race([prechecked.promise, pending]);
    try {
      const changed = await request("PUT", "/SUPPLIER", { orgName: "Concurrent" });
      expect(changed.status).toBe(200);
      await drainDocuments(harness.db, "organization");
      const intermediate = await request("POST", "/search-dsl", {
        filter: { field: "code", op: "eq", value: "SUPPLIER" },
      });
      expect(intermediate).toMatchObject({ body: { data: { items: [{ name: "Concurrent" }] } } });
    } finally {
      release.resolve();
      await pending;
    }
    const result = await pending;
    expect(result).toMatchObject({ status: 200, body: { data: true } });
    await drainDocuments(harness.db, "organization");
    const final = await request("POST", "/search-dsl", {
      filter: { field: "code", op: "eq", value: "SUPPLIER" },
    });
    expect(final).toMatchObject({ body: { data: { items: [{ name: "Original" }] } } });
  });

  test.each(["create", "update"] as const)(
    "rolls back Internal %s source and durable search work together",
    async (operation) => {
      if (operation === "update") await request("POST", "/purveyors", { orgCode: "SUPPLIER", orgName: "Original" });
      const before = {
        closures: await harness.db.select().from(organizationClosures),
        ...(await organizationWriteState()),
      };
      const result = await request(
        operation === "create" ? "POST" : "PUT",
        operation === "create" ? "/purveyors" : "/SUPPLIER",
        operation === "create" ? { orgCode: "NEW", orgName: "New" } : { orgName: "Rolled back" },
        {
          afterRecordOrganizationChanges() {
            throw new Error("injected search registration failure");
          },
        },
      );
      expect(result.status).toBe(500);
      const after = {
        closures: await harness.db.select().from(organizationClosures),
        ...(await organizationWriteState()),
      };
      expect(after).toEqual(before);
    },
  );

  for (const status of [OrganizationStatus.Pause, OrganizationStatus.Disable]) {
    test(`status ${status} reserves the normalized organization code for create and rename`, async () => {
      await seedOrganization(harness.db, {
        orgCode: "SUPPLIER",
        orgName: "Existing supplier",
        orgType: OrganizationType.External,
        status,
      });

      const conflict = await request("POST", "/purveyors", {
        orgCode: "  SUPPLIER  ",
        orgName: "New supplier",
      });
      expect(conflict).toMatchObject({
        status: 409,
        body: { code: "ORG.ALREADY_EXISTS" },
      });
      const rename = await request("PUT", "/GY", { orgCode: "  SUPPLIER  " });
      expect(rename).toMatchObject({ status: 409, body: { code: "ORG.CODE_EXISTS" } });
      const rows = await harness.db.select().from(organizations).orderBy(organizations.id);
      expect(rows).toMatchObject([{ orgCode: "GY" }, { orgCode: "SUPPLIER", orgName: "Existing supplier" }]);
    });
  }

  test("maps a database-decided duplicate to the stable organization code conflict", async () => {
    await seedOrganization(harness.db, {
      orgCode: "SUPPLIER",
      orgName: "Existing supplier",
      orgType: OrganizationType.External,
      status: OrganizationStatus.Disable,
    });

    const conflict = await request(
      "POST",
      "/purveyors",
      { orgCode: "SUPPLIER", orgName: "New supplier" },
      { hideOccupiedCodeInTransaction: "SUPPLIER" },
    );
    expect(conflict).toMatchObject({
      status: 409,
      body: { code: "ORG.CODE_EXISTS" },
    });
  });

  test("normalizes submitted update fields, excludes the target code, and preserves omitted fields", async () => {
    await request("POST", "/purveyors", {
      orgCode: "SUPPLIER",
      orgName: "Original supplier",
    });

    const updated = await request("PUT", "/SUPPLIER", {
      orgCode: "  SUPPLIER  ",
      orgName: "  Updated supplier  ",
    });
    expect(updated).toMatchObject({ status: 200, body: { data: true } });

    const [persisted] = await harness.db.select().from(organizations).where(eq(organizations.orgCode, "SUPPLIER"));
    expect(persisted).toMatchObject({
      orgCode: "SUPPLIER",
      orgName: "Updated supplier",
      orgType: OrganizationType.External,
      status: OrganizationStatus.Enable,
    });
  });

  test("registers and renames a supplier using deleted codes and keeps both historical identities", async () => {
    const original = await seedOrganization(harness.db, { orgCode: "SUPPLIER", isDelete: true });
    const retired = await seedOrganization(harness.db, { orgCode: "REUSED", isDelete: true });

    const created = await request("POST", "/purveyors", { orgCode: "  SUPPLIER  ", orgName: "New" });
    expect(created).toMatchObject({ status: 200, body: { data: true } });
    const current = await harness.db.query.organizations.findFirst({ where: { orgCode: "SUPPLIER", isDelete: false } });
    expect(current?.id).toBeNumber();

    const renamed = await request("PUT", "/SUPPLIER", { orgCode: "  REUSED  " });
    expect(renamed).toMatchObject({ status: 200, body: { data: true } });
    expect((await organizationWriteState()).organizations).toMatchObject([
      { orgCode: "GY" },
      { id: original.id, orgCode: "SUPPLIER", isDelete: true },
      { id: retired.id, orgCode: "REUSED", isDelete: true },
      { id: current?.id, orgCode: "REUSED", orgName: "New", isDelete: false },
    ]);
  });

  test("accepts and persists a 64-character organization code", async () => {
    const maxCode = "M".repeat(64);
    const accepted = await request("POST", "/purveyors", {
      orgCode: maxCode,
      orgName: "Maximum code length",
    });
    expect(accepted.status).toBe(200);

    const persisted = await harness.db.select().from(organizations);
    expect(persisted.map((row) => row.orgCode).sort()).toEqual(["GY", maxCode].sort());
  });

  test.each([
    { field: "blank organization code", input: { orgCode: "   ", orgName: "Supplier" } },
    { field: "65-character organization code", input: { orgCode: "A".repeat(65), orgName: "Supplier" } },
    { field: "blank organization name", input: { orgCode: "SUPPLIER", orgName: "   " } },
  ])("rejects a $field before persistence", async ({ input }) => {
    const rejected = await request("POST", "/purveyors", input);
    expect(rejected.status).toBe(422);

    const persisted = await harness.db.select().from(organizations);
    expect(persisted.map((row) => row.orgCode)).toEqual(["GY"]);
  });

  test("keeps organization codes case-sensitive", async () => {
    for (const orgCode of ["Supplier", "SUPPLIER"]) {
      const created = await request("POST", "/purveyors", { orgCode, orgName: `Organization ${orgCode}` });
      expect(created.status).toBe(200);
    }
    const persisted = await harness.db.select().from(organizations);
    expect(
      persisted
        .filter((row) => row.orgCode !== "GY")
        .map((row) => row.orgCode)
        .sort(),
    ).toEqual(["SUPPLIER", "Supplier"]);
  });

  test("does not impose the organization code limit on names", async () => {
    const longName = `Supplier-${"N".repeat(80)}`;
    const created = await request("POST", "/purveyors", { orgCode: "LONG-NAME", orgName: longName });
    expect(created.status).toBe(200);
    const persisted = await harness.db.select().from(organizations).where(eq(organizations.orgCode, "LONG-NAME"));
    expect(persisted).toMatchObject([{ orgCode: "LONG-NAME", orgName: longName }]);
  });

  test("allows distinct organization codes to share a name", async () => {
    for (const orgCode of ["FIRST", "SECOND"]) {
      const created = await request("POST", "/purveyors", { orgCode, orgName: "Shared name" });
      expect(created.status).toBe(200);
    }
    const persisted = await harness.db.select().from(organizations).orderBy(organizations.id);
    expect(persisted.filter((row) => row.orgCode !== "GY")).toMatchObject([
      { orgCode: "FIRST", orgName: "Shared name" },
      { orgCode: "SECOND", orgName: "Shared name" },
    ]);
  });
});
