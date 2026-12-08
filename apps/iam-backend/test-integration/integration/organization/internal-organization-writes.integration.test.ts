import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { GenericClientRuntimeDto } from "@backend/directory/domain/client";
import { OrganizationCreateDtoSchema } from "@backend/directory/domain/organization";
import { createOrganizationRecords, type OrganizationRecords } from "@backend/directory/organization/internal/records";
import { createInternalOrganizationCommands } from "@backend/directory/organization/internal-commands";
import {
  createInternalOrganizationQueries,
  readEnabledOrganizationByCode,
} from "@backend/directory/organization/internal-queries";
import {
  createOrganizationDocumentQueryRepository,
  createOrganizationDocumentQueryService,
} from "@backend/documents/core/organization";
import { createOrganizationDocumentInvalidation } from "@backend/documents/core/organization/producer";
import {
  createOrganizationDocumentProcessor,
  type OrganizationOutboxJobPayload,
  type OrganizationRebuildJobPayload,
} from "@backend/documents/core/organization/worker";
import { createUserDocumentInvalidation } from "@backend/documents/core/user/producer";
import type { DbTransaction } from "@backend/platform/db";
import { createAuditLogWriter, createAuditRepository } from "@backend/platform/db/audit";
import {
  auditLogs,
  organizationClosures,
  organizationDocumentOutboxEntries,
  organizationResponsibilityAssignments,
  organizations,
  userDocumentOutboxEntries,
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
import { createSourceUnitOfWork } from "@backend/platform/unit-of-work";
import { createInternalAuthenticationHandler } from "@backend/surfaces/integration/middlewares/internal-client-authentication";
import { createInternalMiddlewares } from "@backend/surfaces/integration/routes/internal/_middleware";
import { createOrganizationHandlers } from "@backend/surfaces/integration/routes/internal/organization/organization.handlers";
import { createOrganizationRoute } from "@backend/surfaces/integration/routes/internal/organization/organization.index";
import appConfig from "@backend/surfaces/integration/testing/internal-http.config";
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
let app: ReturnType<typeof createOrganizationApp>;

beforeAll(async () => {
  harness = await createDrizzlePostgresTestHarness();
  app = createOrganizationApp();
});

beforeEach(async () => {
  await harness.reset();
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
  const organizationService = {
    ...createInternalOrganizationQueries((code) => readEnabledOrganizationByCode(harness.db, code)),
    ...createInternalOrganizationCommands(
      {
        uow: createSourceUnitOfWork(harness.db, { warn() {} }),
        async recordOrganizationDocumentChanges(tx, changes) {
          await createOrganizationDocumentInvalidation({
            db: tx.db as DbTransaction,
            lifecycle: tx,
            clock,
            jobProducer: { enqueueOutboxEntries: async () => ({ enqueued: 0 }) },
          }).recordChanges(changes);
          options.afterRecordOrganizationChanges?.();
        },
        async recordUserDocumentChanges(tx, changes) {
          await createUserDocumentInvalidation({
            db: tx.db,
            lifecycle: tx,
            clock,
            jobProducer: { enqueueOutboxEntries: async () => ({ enqueued: 0, jobIds: [] }) },
          }).recordChanges(changes);
        },
      },
      (db) => {
        const repository = createOrganizationRecords(db);
        const checked = options.hideOccupiedCodeInTransaction
          ? {
              ...repository,
              getAnyOrganizationByCode: async (orgCode: string) =>
                orgCode === options.hideOccupiedCodeInTransaction
                  ? null
                  : await repository.getAnyOrganizationByCode(orgCode),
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
    organizationDocument: createOrganizationDocumentQueryService({
      repository: createOrganizationDocumentQueryRepository(harness.db),
    }),
  });
  return createApp(appConfig, {
    env: { NODE_ENV: "test" },
    logger: pino({ enabled: false }),
    routes: {
      "./src/routes/internal/organization/organization.index.ts": {
        default: createOrganizationRoute(handlers),
      },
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
    userOutbox: await harness.db.select().from(userDocumentOutboxEntries).orderBy(userDocumentOutboxEntries.id),
    organizationOutbox: await harness.db
      .select()
      .from(organizationDocumentOutboxEntries)
      .orderBy(organizationDocumentOutboxEntries.id),
  };
}

async function publishOrganizationChanges(mode: "ordinary" | "repair" = "ordinary") {
  const rebuilds: OrganizationRebuildJobPayload[] = [];
  const sourceJobs: OrganizationOutboxJobPayload[] = [];
  const processor = createOrganizationDocumentProcessor({
    db: harness.db,
    jobProducer: {
      async enqueueOutboxEntries(payloads) {
        sourceJobs.push(...payloads);
        return { enqueued: payloads.length };
      },
      async enqueueRebuilds(payloads) {
        rebuilds.push(...payloads);
        return { enqueued: payloads.length };
      },
    },
  });
  if (mode === "repair") {
    await processor.repairFailedOrStale({ staleBefore: new Date(0), limit: 100 });
  } else {
    const changes = await harness.db
      .select()
      .from(organizationDocumentOutboxEntries)
      .where(eq(organizationDocumentOutboxEntries.status, "pending"));
    sourceJobs.push(...changes.map((change) => ({ outboxId: change.id })));
  }
  for (const payload of sourceJobs) await processor.processOutbox(payload);
  for (const payload of rebuilds) await processor.processRebuild(payload);
  if (mode === "repair") return await processor.repairFailedOrStale({ staleBefore: new Date(0), limit: 100 });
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
      expect(after.userOutbox).toHaveLength(before.userOutbox.length + 1);
      expect(after.organizationOutbox).toHaveLength(before.organizationOutbox.length + 1);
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
    await publishOrganizationChanges();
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
      await publishOrganizationChanges();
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
      userSourcesBefore = (
        await harness.db.select({ id: userDocumentOutboxEntries.id }).from(userDocumentOutboxEntries)
      ).map(({ id }) => id);
    } finally {
      release.resolve();
      await pending;
    }
    const updated = await pending;
    expect(updated).toMatchObject({ status: 200, body: { data: true } });
    const [actualTarget] = await harness.db.select().from(organizations).where(eq(organizations.orgCode, "A"));
    expect(actualTarget).toMatchObject({ orgName: "Actual updated name" });
    expect(actualTarget?.id).not.toBe(original.id);
    const userSources = await harness.db.select().from(userDocumentOutboxEntries);
    expect(userSources.filter(({ id }) => !userSourcesBefore.includes(id))).toMatchObject([
      { source: { change: { kind: "organization", organizationId: actualTarget!.id } } },
    ]);
    await publishOrganizationChanges();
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
    await publishOrganizationChanges();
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
    let committedChanges: (typeof organizationDocumentOutboxEntries.$inferSelect)[] = [];
    let committedSource: (typeof organizations.$inferSelect)[] = [];
    let committedUserSources: (typeof userDocumentOutboxEntries.$inferSelect)[] = [];
    try {
      await Promise.race([prechecked.promise, pending]);
      await reassignCode("rename-only");
      await publishOrganizationChanges();
      committedChanges = await harness.db
        .select()
        .from(organizationDocumentOutboxEntries)
        .orderBy(organizationDocumentOutboxEntries.id);
      committedSource = await harness.db.select().from(organizations).orderBy(organizations.id);
      committedUserSources = await harness.db
        .select()
        .from(userDocumentOutboxEntries)
        .orderBy(userDocumentOutboxEntries.id);
    } finally {
      release.resolve();
      await pending;
    }
    const result = await pending;
    const afterChanges = await harness.db
      .select()
      .from(organizationDocumentOutboxEntries)
      .orderBy(organizationDocumentOutboxEntries.id);
    const afterSource = await harness.db.select().from(organizations).orderBy(organizations.id);
    expect(result).toMatchObject({ status: 200, body: { data: true } });
    expect(afterChanges).toEqual(committedChanges);
    expect(afterSource).toEqual(committedSource);
    const afterUserSources = await harness.db
      .select()
      .from(userDocumentOutboxEntries)
      .orderBy(userDocumentOutboxEntries.id);
    expect(afterUserSources).toEqual(committedUserSources);
    const completedRepair = await publishOrganizationChanges("repair");
    expect(completedRepair).toMatchObject({ enqueued: 0, failed: 0 });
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
    await publishOrganizationChanges();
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
    await publishOrganizationChanges();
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
    await publishOrganizationChanges();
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
    await publishOrganizationChanges();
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
    await publishOrganizationChanges();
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
      await publishOrganizationChanges();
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
    await publishOrganizationChanges();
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
        source: await harness.db.select().from(organizations),
        closures: await harness.db.select().from(organizationClosures),
        changes: await harness.db.select().from(organizationDocumentOutboxEntries),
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
        source: await harness.db.select().from(organizations),
        closures: await harness.db.select().from(organizationClosures),
        changes: await harness.db.select().from(organizationDocumentOutboxEntries),
      };
      expect(after).toEqual(before);
    },
  );

  for (const occupiedBy of ["disabled", "soft-deleted"] as const) {
    test(`returns a stable conflict when a ${occupiedBy} organization occupies the normalized code`, async () => {
      await seedOrganization(harness.db, {
        orgCode: "SUPPLIER",
        orgName: "Existing supplier",
        orgType: OrganizationType.External,
        status: occupiedBy === "disabled" ? OrganizationStatus.Disable : OrganizationStatus.Enable,
        isDelete: occupiedBy === "soft-deleted",
      });

      const conflict = await request("POST", "/purveyors", {
        orgCode: "  SUPPLIER  ",
        orgName: "New supplier",
      });
      expect(conflict).toMatchObject({
        status: 409,
        body: { code: "ORG.ALREADY_EXISTS" },
      });
      const rows = await harness.db.select().from(organizations).where(eq(organizations.orgCode, "SUPPLIER"));
      expect(rows).toHaveLength(1);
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

  test("uses the normalized update code for conflicts including tombstones", async () => {
    await request("POST", "/purveyors", {
      orgCode: "SUPPLIER",
      orgName: "Supplier",
    });
    await seedOrganization(harness.db, {
      orgCode: "OCCUPIED",
      orgName: "Deleted",
      orgType: OrganizationType.External,
      isDelete: true,
    });

    const conflict = await request("PUT", "/SUPPLIER", { orgCode: "  OCCUPIED  " });
    expect(conflict).toMatchObject({
      status: 409,
      body: { code: "ORG.CODE_EXISTS" },
    });
    const [persisted] = await harness.db.select().from(organizations).where(eq(organizations.orgCode, "SUPPLIER"));
    expect(persisted).toMatchObject({ orgCode: "SUPPLIER", orgName: "Supplier" });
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
