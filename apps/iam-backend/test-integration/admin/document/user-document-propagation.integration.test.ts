import { beforeEach, expect, mock, test } from "bun:test";
import { createEndEmployment } from "@backend/directory/employment/admin-commands";
import { readPublishedUserDocument } from "@backend/documents/core/testing";
import {
  createSubjectFactsReader,
  createSubjectFactsRedisCache,
  DocumentFactsCacheRecordSchema,
} from "@backend/documents/core/user/subject-facts";
import { createUserDocumentJobProducer, createUserDocumentWorkerModule } from "@backend/documents/jobs/documents/user";
import { employments } from "@backend/platform/db/schema/public";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import {
  seedClient,
  seedEmployment,
  seedOrganization,
  seedPosition,
  seedRole,
  seedUser,
} from "@backend/platform/db/testing/seed";
import { createErrorHandler } from "@backend/platform/http/middlewares/error-handler";
import { mapUnitOfWork } from "@backend/platform/unit-of-work";
import { createAdminApiRepositories } from "@backend/surfaces/admin/composition/repositories";
import { createAdminApiUnitOfWork } from "@backend/surfaces/admin/composition/tx";
import { createAdminApiUseCases } from "@backend/surfaces/admin/composition/use-cases";
import { createEndEmploymentDependencies } from "@backend/surfaces/admin/composition/use-cases/end-employment";
import { createRoleAdapter } from "@backend/surfaces/admin/routes/admin/role/role.adapter";
import { createOrganizationService } from "@backend/surfaces/admin/services/organization/organization.service";
import { createPositionService } from "@backend/surfaces/admin/services/position/position.service";
import type { AdminRoleTransactionPorts } from "@backend/surfaces/admin/services/role/role.service";
import { createRoleService } from "@backend/surfaces/admin/services/role/role.service";
import {
  addTestAdminAuthorizationMiddleware,
  testFullOrganizationResponsibilityAuthorization,
} from "@backend/surfaces/admin/testing/admin-authorization";
import { mountAdminRpc, readAdminResult, requestAdminMutation } from "@backend/surfaces/admin/testing/admin-rpc";
import {
  EmploymentStatus,
  OrganizationResponsibilityTypeCode,
  OrganizationType,
  RoleAssignmentTargetType,
  RoleStatus,
} from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import type { openOwnedRedisClient } from "@iam/test-support/external-test-resources";
import { createExclusiveRedisTestHarness, runWithOwnedTestResources } from "@iam/test-support/external-test-resources";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";

const observedAt = new Date("2026-10-26T12:00:00Z");
const logger = { info() {}, warn() {}, error() {} };

const getPg = useDrizzlePostgresTestHarness();
beforeEach(async () => {
  await seedClient(getPg().db, {
    id: 1,
    clientCode: "test-client",
    clientName: "Test client",
    clientSecret: "synthetic",
    extAttributes: {},
  });
  await seedRole(getPg().db, { roleCode: "ROLE", roleName: "Role", clientId: 1 });
  await seedUser(getPg().db, { id: 1, username: "holder", name: "Holder" });
  await seedOrganization(getPg().db, {
    id: 10,
    orgCode: "ROOT",
    orgName: "Root",
    orgType: OrganizationType.Company,
  });
  await seedPosition(getPg().db, { id: 20, posCode: "POSITION", posName: "Position" });
  await seedEmployment(getPg().db, {
    id: 30,
    userId: 1,
    orgId: 10,
    posId: 20,
    startTime: "2026-10-01",
  });
});

function runtime(
  decorateRole: (tx: AdminRoleTransactionPorts) => AdminRoleTransactionPorts = (tx) => tx,
  options: {
    factsRedis?: Awaited<ReturnType<typeof openOwnedRedisClient>>;
    pausePosition?: { reached: () => void; released: Promise<void> };
    pauseOrganization?: { reached: () => void; released: Promise<void> };
  } = {},
) {
  let currentTime = observedAt;
  const runtimeClock = { nowDate: () => currentTime };
  const jobs: Array<{ id: string; name: string; data: unknown }> = [];
  const queue = {
    async addBulk(batch: Array<{ name: string; data: unknown; opts: { jobId: string } }>) {
      const added = batch.map(({ name, data, opts }) => ({ id: opts.jobId, name, data }));
      jobs.push(...added);
      return added;
    },
    async close() {},
  };
  const jobProducer = createUserDocumentJobProducer(queue);
  const uow = createAdminApiUnitOfWork({
    db: getPg().db,
    logger,
    clock: runtimeClock,
    userDocumentJobProducer: jobProducer,
    organizationDocumentJobProducer: {
      async enqueueOutboxEntries(entries) {
        return { enqueued: entries.length };
      },
    },
  });
  const repositories = createAdminApiRepositories(getPg().db);
  const role = createRoleService({
    roleRepository: repositories.role,
    uow: mapUnitOfWork(uow, (tx) =>
      decorateRole({
        roleRepository: tx.repositories.role,
        auditService: tx.auditService,
        userDocumentInvalidation: tx.userDocumentInvalidation,
      }),
    ),
  });
  const position = createPositionService({
    positionRepository: repositories.position,
    customAttributeDefinitions: repositories.customAttribute,
    uow: mapUnitOfWork(uow, (tx) => ({
      positionRepository: tx.repositories.position,
      customAttributeDefinitions: tx.repositories.customAttribute,
      auditService: tx.auditService,
      userDocumentInvalidation: {
        async recordChanges(changes) {
          await tx.userDocumentInvalidation.recordChanges(changes);
          options.pausePosition?.reached();
          await options.pausePosition?.released;
        },
      },
    })),
  });
  const { employment, organizationResponsibility } = createAdminApiUseCases({
    endEmployment: createEndEmployment(
      createEndEmploymentDependencies({
        db: getPg().db,
        clock: runtimeClock,
        logger,
        jobProducer,
      }),
    ),
    clock: runtimeClock,
    unitOfWork: uow,
    userReader: repositories.user,
    sessionRevocation: {
      prepareUserSessionRevocation: async () => {
        throw new Error("Unexpected session revocation");
      },
    },
    subjectAccessLifecycle: {
      run: async () => {
        throw new Error("Unexpected Subject Access transition");
      },
    },
  });
  const organization = createOrganizationService({
    organizationRepository: repositories.organization,
    customAttributeDefinitions: repositories.customAttribute,
    responsibilityReader: repositories.organizationResponsibility,
    uow: mapUnitOfWork(uow, (tx) => ({
      organizationRepository: tx.repositories.organization,
      customAttributeDefinitions: tx.repositories.customAttribute,
      auditService: tx.auditService,
      responsibilityParentLifecycle: tx.responsibilityParentLifecycle,
      organizationDocumentInvalidation: tx.organizationDocumentInvalidation,
      userDocumentInvalidation: {
        async recordChanges(changes) {
          await tx.userDocumentInvalidation.recordChanges(changes);
          options.pauseOrganization?.reached();
          await options.pauseOrganization?.released;
        },
      },
    })),
  });
  let processJob: ((job: { id: string; name: string; data: unknown }) => Promise<unknown>) | undefined;
  const worker = createUserDocumentWorkerModule({
    db: getPg().db,
    redis: { host: "localhost", port: 6379, db: 0 },
    subjectFactsRedis: options.factsRedis ?? {
      async eval() {
        return 1;
      },
    },
    subjectAccessRepair: {
      async repairSubject() {
        return { status: "stable" };
      },
    },
    logger,
    clock: runtimeClock,
    config: { concurrency: 1, rebuildBatchSize: 10, backfillBatchSize: 10 },
    factories: {
      createQueue: (() => queue) as never,
      createWorker: ((input: { processor: typeof processJob }) => {
        processJob = input.processor;
        return { async close() {}, on() {} };
      }) as never,
    },
  });
  const factsReader = createSubjectFactsReader({
    db: getPg().db,
    cache: options.factsRedis
      ? createSubjectFactsRedisCache(options.factsRedis)
      : {
          async read() {
            return null;
          },
          async publish() {
            return { status: "published" };
          },
        },
  });
  async function readFacts(username = "holder") {
    const account = await getPg().db.query.users.findFirst({ where: { username } });
    if (!account) throw new Error("Expected a source identity for the published-facts read");
    const facts = await factsReader.read(account.subjectIdentifier);
    if (!facts) throw new Error("Expected published User Document facts");
    return facts;
  }
  return {
    role,
    position,
    employment: employment.createEmployment,
    availability: employment.changeEmploymentAvailability,
    organization,
    responsibility: organizationResponsibility.createAssignment,
    responsibilityLifecycle: organizationResponsibility.manageAssignmentLifecycle,
    endEmployment: employment.endEmployment,
    worker,
    observeAt(value: Date) {
      currentTime = value;
    },
    readFacts,
    async flush() {
      const consumed = [];
      for (let next = jobs.shift(); next; next = jobs.shift()) {
        if (!processJob) throw new Error("Worker has not started");
        await processJob(next);
        consumed.push(next);
      }
      return consumed;
    },
    async replay(consumed: typeof jobs) {
      if (!processJob) throw new Error("Worker has not started");
      for (const job of consumed) await processJob(job);
    },
    async readRoles(username = "holder") {
      const facts = await readFacts(username);
      return facts.employments.flatMap((employment) => Object.values(employment.clientRoles).flat());
    },
  };
}

async function seedDescendantHolder() {
  await seedOrganization(getPg().db, {
    id: 11,
    parentId: 10,
    businessParentId: 10,
    orgCode: "CHILD",
    orgName: "Child",
    orgType: OrganizationType.Department,
  });
  await getPg().db.update(employments).set({ orgId: 11 }).where(eq(employments.id, 30));
  await seedUser(getPg().db, { id: 2, username: "root-holder", name: "Root holder" });
  await seedEmployment(getPg().db, {
    id: 31,
    userId: 2,
    orgId: 10,
    posId: 20,
    startTime: "2026-10-01",
  });
}

async function seedResponsibilityTarget() {
  await seedOrganization(getPg().db, {
    id: 40,
    orgCode: "TARGET_ROOT",
    orgName: "Target ancestor",
    orgType: OrganizationType.Company,
  });
  await seedOrganization(getPg().db, {
    id: 41,
    orgCode: "TARGET",
    orgName: "Target",
    parentId: 40,
    businessParentId: 40,
  });
}

test("an Organization change expands at processing time to a later cross-tree responsibility holder", async () => {
  await seedResponsibilityTarget();
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const context = runtime(undefined, {
    pauseOrganization: { reached: () => reached.resolve(), released: release.promise },
  });
  await context.worker.startConsumers();
  const updating = context.organization.updateOrganization("TARGET_ROOT", { orgName: "New target ancestor" });
  try {
    await Promise.race([reached.promise, updating]);
    context.observeAt(new Date(observedAt.getTime() + 1000));
    await context.responsibility.execute(
      {
        employmentId: 30,
        targetOrganizationCode: "TARGET",
        typeCode: OrganizationResponsibilityTypeCode.Head,
      },
      { authorization: testFullOrganizationResponsibilityAuthorization },
    );
    await context.flush();
    const before = await context.readFacts();
    expect(before.employments[0]?.responsibilities[0]?.targetOrganization.path[0]?.name).toBe("Target ancestor");
    release.resolve();
    await updating;
    await context.flush();
    const after = await context.readFacts();
    expect(after.employments[0]?.responsibilities[0]?.targetOrganization.path[0]?.name).toBe("New target ancestor");
  } finally {
    release.resolve();
    await Promise.allSettled([updating]);
    await context.worker.close();
  }
}, 15_000);

test.each(["responsibility", "employment"] as const)(
  "ending a %s removes published facts through the original holder",
  async (operation) => {
    await seedResponsibilityTarget();
    const context = runtime();
    await context.worker.startConsumers();
    try {
      const created = await context.responsibility.execute(
        {
          employmentId: 30,
          targetOrganizationCode: "TARGET",
          typeCode: OrganizationResponsibilityTypeCode.Head,
        },
        { authorization: testFullOrganizationResponsibilityAuthorization },
      );
      await context.flush();
      const before = await context.readFacts();
      expect(before.employments[0]?.responsibilities).toHaveLength(1);
      context.observeAt(new Date(observedAt.getTime() + 1000));
      if (operation === "responsibility")
        await context.responsibilityLifecycle.execute(
          { id: created.result.id, command: "end" },
          { authorization: testFullOrganizationResponsibilityAuthorization },
        );
      else await context.endEmployment.execute({ employmentId: 30 });
      await context.flush();
      const after = await context.readFacts();
      if (operation === "responsibility") {
        expect(after.employments).toHaveLength(1);
        expect(after.employments[0]?.responsibilities).toEqual([]);
      } else expect(after.employments).toEqual([]);
    } finally {
      await context.worker.close();
    }
  },
);

test.each([
  { operation: "narrow", rootRoles: ["ROLE"] },
  { operation: "delete", rootRoles: [] },
] as const)(
  "organization assignment $operation removes old descendant authorization and replays safely",
  async ({ operation, rootRoles }) => {
    await seedDescendantHolder();
    const context = runtime();
    await context.worker.startConsumers();
    try {
      const created = await context.role.createAssignment("ROLE", {
        targetType: RoleAssignmentTargetType.Organization,
        orgCode: "ROOT",
        includeDescendants: true,
      });
      await context.flush();
      const before = await context.readRoles();
      expect(before).toEqual(["ROLE"]);
      if (operation === "narrow") await context.role.updateAssignmentScope("ROLE", created.result.id, false);
      else await context.role.deleteAssignment("ROLE", created.result.id);
      const consumed = await context.flush();
      const descendantRoles = await context.readRoles();
      const remainingRootRoles = await context.readRoles("root-holder");
      expect(descendantRoles).toEqual([]);
      expect(remainingRootRoles).toEqual([...rootRoles]);
      const settled = await getPg().db.query.userDocumentRebuildStates.findMany({
        columns: { userId: true, version: true, status: true },
        orderBy: { userId: "asc" },
      });
      expect(settled.every(({ status }) => status === "processed")).toBe(true);
      await context.replay(consumed);
      await context.flush();
      const replayed = await getPg().db.query.userDocumentRebuildStates.findMany({
        columns: { userId: true, version: true, status: true },
        orderBy: { userId: "asc" },
      });
      expect(replayed).toEqual(settled);
    } finally {
      await context.worker.close();
    }
  },
);

test.each([
  RoleAssignmentTargetType.Employment,
  RoleAssignmentTargetType.Position,
  RoleAssignmentTargetType.Organization,
])("Role state changes propagate through the %s assignment target and physical deletion", async (targetType) => {
  const context = runtime();
  await context.worker.startConsumers();
  try {
    const created = await context.role.createAssignment("ROLE", {
      targetType,
      ...(targetType === RoleAssignmentTargetType.Employment
        ? { employmentId: 30 }
        : targetType === RoleAssignmentTargetType.Position
          ? { posCode: "POSITION" }
          : { orgCode: "ROOT", includeDescendants: false }),
    });
    await context.flush();
    const initial = await context.readRoles();
    expect(initial).toEqual(["ROLE"]);
    await context.role.updateRoleStatus("ROLE", RoleStatus.Pause);
    await context.flush();
    const paused = await context.readRoles();
    expect(paused).toEqual([]);
    await context.role.updateRoleStatus("ROLE", RoleStatus.Enable);
    await context.flush();
    const enabled = await context.readRoles();
    expect(enabled).toEqual(["ROLE"]);
    await context.role.deleteAssignment("ROLE", created.result.id);
    await context.flush();
    const deleted = await context.readRoles();
    expect(deleted).toEqual([]);
  } finally {
    await context.worker.close();
  }
});

test.each(["create", "resume"] as const)(
  "a Position change catches a concurrent Employment %s after it published the old name",
  async (operation) => {
    if (operation === "create") await getPg().db.delete(employments);
    else await getPg().db.update(employments).set({ status: EmploymentStatus.Pause }).where(eq(employments.id, 30));
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const context = runtime(undefined, {
      pausePosition: { reached: () => reached.resolve(), released: release.promise },
    });
    await context.worker.startConsumers();
    const updating = context.position.updatePosition("POSITION", { posName: "New position" });
    try {
      await Promise.race([reached.promise, updating]);
      if (operation === "create")
        await context.employment.execute({ username: "holder", orgCode: "ROOT", posCode: "POSITION" });
      else await context.availability.execute({ employmentId: 30, command: "resume", expectedAncestorOrgCode: "ROOT" });
      await context.flush();
      const before = await context.readFacts();
      expect(before.employments[0]?.position.name).toBe("Position");
      release.resolve();
      await updating;
      await context.flush();
      const after = await context.readFacts();
      expect(after.employments[0]?.position.name).toBe("New position");
    } finally {
      release.resolve();
      await Promise.allSettled([updating]);
      await context.worker.close();
    }
  },
  15_000,
);

test("Role deletion rolls back its source fact and audit when Outbox registration fails", async () => {
  const sentinel = new Error("Injected source registration failure");
  const context = runtime((tx) => ({
    ...tx,
    userDocumentInvalidation: {
      async recordChanges(changes) {
        await tx.userDocumentInvalidation.recordChanges(changes);
        throw sentinel;
      },
    },
  }));
  expect(await captureRejection(context.role.deleteRole("ROLE"))).toBe(sentinel);
  const role = await context.role.getRoleDetailByCode("ROLE");
  const work = await getPg().db.query.userDocumentOutboxEntries.findMany();
  const audits = await getPg().db.query.auditLogs.findMany();
  expect(role.roleCode).toBe("ROLE");
  expect(work).toEqual([]);
  expect(audits).toEqual([]);
  await context.worker.close();
});

test.each([
  { targetType: RoleAssignmentTargetType.Employment, employmentId: 30 },
  { targetType: RoleAssignmentTargetType.Position, posCode: "POSITION" },
  { targetType: RoleAssignmentTargetType.Organization, orgCode: "ROOT" },
] as const)("Admin publishes and revokes Global Roles through $targetType assignments", async (target) => {
  await runWithOwnedTestResources(async (lifecycle) => {
    const redis = createExclusiveRedisTestHarness();
    lifecycle.registerCleanup(() => redis.close());
    const { clients: scope } = await redis.openScope("admin-api", ["redis", "observer"]);
    const context = runtime(undefined, { factsRedis: scope.redis });
    lifecycle.registerCleanup(() => context.worker.close());
    await context.worker.startConsumers();

    await seedOrganization(getPg().db, {
      id: 11,
      orgCode: "OTHER",
      orgName: "Other",
      orgType: OrganizationType.Company,
    });
    await seedPosition(getPg().db, { id: 21, posCode: "OTHER", posName: "Other position" });
    await seedUser(getPg().db, { id: 2, username: "unaffected", name: "Unaffected" });
    await Promise.all(
      [
        { id: 31, userId: 1, orgId: 11, posId: 21, startTime: "2026-10-01" },
        { id: 32, userId: 2, orgId: 11, posId: 21, startTime: "2026-10-01" },
      ].map((values) => seedEmployment(getPg().db, values)),
    );
    const app = new Hono();
    addTestAdminAuthorizationMiddleware(app);
    app.onError(createErrorHandler({ error: mock(), warn: mock(), info: mock() }));
    mountAdminRpc(app, { role: createRoleAdapter({ roleService: context.role }).roleAdminRouter });
    const request = (procedure: string, input: object) => requestAdminMutation(app, `admin.role.${procedure}`, input);

    const appRole = await request("assignments.create", {
      roleCode: "ROLE",
      data: {
        targetType: RoleAssignmentTargetType.Employment,
        employmentId: 30,
      },
    });
    expect(appRole.status).toBe(200);
    await context.flush();
    const subject = await getPg().db.query.users.findFirst({ where: { id: 1 } });
    if (!subject) throw new Error("Expected a source user");
    const cache = createSubjectFactsRedisCache(scope.observer);
    async function readPublication(codes: string[], previousVersion?: string) {
      const row = await readPublishedUserDocument(getPg().db, 1);
      if (!row?.document) throw new Error("Expected a published User Document");
      if (previousVersion !== undefined) expect(BigInt(row.sourceVersion)).toBeGreaterThan(BigInt(previousVersion));
      const { document } = row;
      const record = DocumentFactsCacheRecordSchema.parse(
        JSON.parse((await cache.read(row.subjectIdentifier)) ?? "null"),
      );
      if (record.kind !== "document") throw new Error("Expected a published Facts cache record");
      expect(record.sourceVersion).toBe(row.sourceVersion);
      expect(record.facts.employments).toEqual(document.employments);
      const facts = await context.readFacts();
      expect(facts.sourceVersion).toBe(row.sourceVersion);
      expect(facts.employments).toEqual(document.employments);
      expect(
        facts.employments.map((employment) => ({
          position: employment.position.code,
          global: employment.globalRoles,
          client: Object.values(employment.clientRoles).flat(),
        })),
      ).toEqual([
        { position: "OTHER", global: [], client: [] },
        { position: "POSITION", global: codes, client: ["ROLE"] },
      ]);
      const unaffected = await getPg().db.query.userDocuments.findFirst({ where: { userId: 2 } });
      expect(unaffected).toBeUndefined();
      return row.sourceVersion;
    }

    const original = await readPublication([]);
    const legacy = await readPublishedUserDocument(getPg().db, 1);
    expect(legacy?.document?.employments[0]?.globalRoles).toEqual([]);
    const emptyCache = createSubjectFactsRedisCache(scope.redis, { keyPrefix: "test:global-role:fallback:" });
    expect(await emptyCache.read(subject.subjectIdentifier)).toBeNull();
    const fallbackReader = createSubjectFactsReader({ db: getPg().db, cache: emptyCache });
    expect(await fallbackReader.read(subject.subjectIdentifier)).toEqual(await context.readFacts());
    const cachedAfterFallback = await emptyCache.read(subject.subjectIdentifier);
    expect(JSON.parse(cachedAfterFallback ?? "null")).toMatchObject({ kind: "document", sourceVersion: original });

    const created = await request("create", { roleType: "global", roleCode: "global:reviewer", roleName: "Reviewer" });
    expect(created.status).toBe(200);
    const roleCode = "global:reviewer";
    const assigned = await request("assignments.create", { roleCode, data: target });
    expect(assigned.status).toBe(200);
    const { result } = z.object({ result: z.object({ id: z.number() }) }).parse(await readAdminResult(assigned));
    await context.flush();
    const assignedVersion = await readPublication(["global:reviewer"], original);

    expect((await request("delete", { roleCode })).status).toBe(409);

    expect((await request("updateStatus", { roleCode, status: RoleStatus.Disable })).status).toBe(200);
    await context.flush();
    const disabledVersion = await readPublication([], assignedVersion);

    expect((await request("updateStatus", { roleCode, status: RoleStatus.Enable })).status).toBe(200);
    await context.flush();
    const enabledVersion = await readPublication(["global:reviewer"], disabledVersion);

    expect((await request("assignments.delete", { roleCode, assignmentId: result.id })).status).toBe(200);
    await context.flush();
    await readPublication([], enabledVersion);

    expect((await request("delete", { roleCode })).status).toBe(200);
    await context.flush();
    await readPublication([]);
  });
});
