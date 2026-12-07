import { beforeEach, expect, test } from "bun:test";
import {
  createOrganizationResponsibilityAdminCommands,
  createOrganizationResponsibilityRepository,
  createOrganizationResponsibilityService,
} from "@backend/directory/organization-responsibility/admin";
import { createCurrentUserDocumentPostgresReadiness } from "@backend/documents/core/user/worker";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import {
  organizationResponsibilityAssignments as assignments,
  auditLogs,
  organizationResponsibilityTypes as types,
  userDocumentOutboxEntries,
} from "@backend/platform/db/schema/public";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import {
  seedDefaultOrganizationResponsibilityTypes,
  seedEmployment,
  seedOrganization,
  seedOrganizationResponsibilityType,
  seedPosition,
  seedUser,
} from "@backend/platform/db/testing/seed";
import { createAdminDirectoryCommandDependencies } from "@backend/surfaces/admin/bootstrap";
import { createAdminAuthorizationContextHandler } from "@backend/surfaces/admin/middlewares/admin-authorization.context";
import { createAdminAuthorizationAdapter } from "@backend/surfaces/admin/routes/admin/authorization/authorization.adapter";
import { createOrganizationResponsibilityAdapter } from "@backend/surfaces/admin/routes/admin/organization-responsibility/organization-responsibility.adapter";
import { addTestAdminAuthorizationMiddleware } from "@backend/surfaces/admin/testing/admin-authorization";
import {
  mountAdminRpc,
  readAdminError,
  readAdminResult,
  requestAdminMutation,
  requestAdminQuery,
} from "@backend/surfaces/admin/testing/admin-rpc";
import {
  OrganizationResponsibilityAssignmentCardinality as Cardinality,
  OrganizationResponsibilityAssignmentStatus as Status,
} from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { captureRejection } from "@iam/test-support/assertions";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { createTestAdminPolicy, seedHrActor } from "../support/admin-harness";
import { waitForPostgresLock } from "../support/postgres-lock";
import { createUserDocumentPublicationFixture } from "../support/user-document-workflow";

const getHarness = useDrizzlePostgresTestHarness();
const now = new Date("2026-08-20T00:00:00.000Z");
const code = "safety_owner";
const name = "安全负责人";
const typeInput = { code, name, assignmentCardinality: Cardinality.Single };

beforeEach(async () => {
  await seedDefaultOrganizationResponsibilityTypes(getHarness().db);
});

function adminClient(hr?: Awaited<ReturnType<typeof seedHrActor>>) {
  const { db } = getHarness();
  const deferJobs = { enqueueOutboxEntries: async () => ({ enqueued: 0 }) };
  const source = createAdminDirectoryCommandDependencies({
    db,
    logger: { warn() {} },
    clock: { nowDate: () => now },
    jobProducer: deferJobs,
    organizationDocumentJobProducer: deferJobs,
  });
  const commands = createOrganizationResponsibilityAdminCommands(source);
  const responsibility = createOrganizationResponsibilityAdapter({
    ...commands,
    typeCommands: commands,
    service: createOrganizationResponsibilityService({ repository: createOrganizationResponsibilityRepository(db) }),
  });
  const app = new Hono();
  addTestAdminAuthorizationMiddleware(app, hr?.roles ?? ["iam:admin"], hr);
  if (hr) app.use("*", createAdminAuthorizationContextHandler(createTestAdminPolicy(db)));
  mountAdminRpc(app, {
    authorization: createAdminAuthorizationAdapter().authorizationAdminRouter,
    organizationResponsibility: responsibility.organizationResponsibilityAdminRouter,
  });
  const mutate = async (method: string, input: object) =>
    requestAdminMutation(app, `admin.organizationResponsibility.${method}`, input);
  return {
    mutate,
    listTypes: () => requestAdminQuery(app, "admin.organizationResponsibility.listTypes", {}),
    assignment: (id: number) => requestAdminQuery(app, "admin.organizationResponsibility.detailAssignment", { id }),
    capabilities: () => requestAdminQuery(app, "admin.authorization.capabilitySummary", {}),
    async createAssignment(employmentId: number, typeCode = code) {
      const response = await mutate("createAssignment", { orgCode: "TARGET", employmentId, typeCode });
      expect(response.status).toBe(200);
      return z.object({ result: z.object({ id: z.number() }) }).parse(await readAdminResult(response)).result.id;
    },
  };
}

async function seedEndpoints() {
  const { db } = getHarness();
  const holder = await seedOrganization(db, { orgCode: "HOLDER" });
  const target = await seedOrganization(db, { orgCode: "TARGET" });
  const position = await seedPosition(db);
  const user = await seedUser(db);
  const employment = await seedEmployment(db, {
    userId: user.id,
    orgId: holder.id,
    posId: position.id,
    startTime: "2026-01-01",
  });
  return { holder, target, employment, position, user };
}

async function expectError(response: Response, status: number, serviceCode?: string) {
  expect(response.status).toBe(status);
  if (serviceCode !== undefined) expect(await readAdminError(response)).toMatchObject({ serviceCode });
}

test("lists database types and grants only full administrators type management", async () => {
  const { db } = getHarness();
  const { holder, employment } = await seedEndpoints();
  const admin = adminClient();
  const hr = adminClient(await seedHrActor(db, [holder.id]));

  expect(await readAdminResult(await admin.capabilities())).toMatchObject({
    collectionActions: { organizationResponsibility: { manageTypes: { allowed: true, reason: null } } },
  });
  expect(await readAdminResult(await hr.capabilities())).toMatchObject({
    collectionActions: {
      organizationResponsibility: { manageTypes: { allowed: false, reason: "ACTION_NOT_GRANTED" } },
    },
  });
  await expectError(await hr.mutate("createType", typeInput), 403);
  await expectError(await hr.mutate("updateType", { code, patch: { name } }), 403);
  await expectError(await hr.mutate("setTypeEnabled", { code, enabled: false }), 403);
  await expectError(
    await hr.mutate("createAssignment", { orgCode: "TARGET", employmentId: employment.id, typeCode: code }),
    404,
    DirectoryErrorCode.OrganizationResponsibilityAssignmentNotFound,
  );

  await expectError(
    await admin.mutate("createAssignment", { orgCode: "TARGET", employmentId: employment.id, typeCode: code }),
    404,
    DirectoryErrorCode.OrganizationResponsibilityTypeNotFound,
  );
  expect(await readAdminResult(await admin.mutate("createType", { ...typeInput, name: ` ${name} ` }))).toEqual({
    changed: true,
    result: { ...typeInput, description: null, displayOrder: 0, enabled: true },
  });
  await expectError(
    await admin.mutate("createType", typeInput),
    409,
    DirectoryErrorCode.OrganizationResponsibilityTypeCodeDuplicate,
  );
  await expectError(await admin.mutate("updateType", { code, patch: {} }), 400);
  await expectError(
    await admin.mutate("updateType", { code: "missing", patch: { name } }),
    404,
    DirectoryErrorCode.OrganizationResponsibilityTypeNotFound,
  );
  await expectError(
    await admin.mutate("setTypeEnabled", { code: "missing", enabled: false }),
    404,
    DirectoryErrorCode.OrganizationResponsibilityTypeNotFound,
  );
  expect(await readAdminResult(await admin.mutate("updateType", { code, patch: { name } }))).toEqual({
    changed: false,
    result: null,
  });
  expect(await db.select().from(auditLogs)).toHaveLength(1);
  expect(await db.select().from(userDocumentOutboxEntries)).toEqual([]);

  expect(await readAdminResult(await hr.listTypes())).toMatchObject([
    { code, name, enabled: true },
    { code: "head", displayOrder: 10 },
    { code: "supervising", displayOrder: 20 },
  ]);
});

test("switches configured cardinality, keeps ended history, and audits type state intent", async () => {
  const { db } = getHarness();
  const { holder, employment, position } = await seedEndpoints();
  const secondUser = await seedUser(db);
  const secondEmployment = await seedEmployment(db, {
    userId: secondUser.id,
    orgId: holder.id,
    posId: position.id,
    startTime: "2026-01-01",
  });
  const admin = adminClient();
  expect((await admin.mutate("createType", typeInput)).status).toBe(200);
  const first = await admin.createAssignment(employment.id);
  const assignSecond = () =>
    admin.mutate("createAssignment", { orgCode: "TARGET", employmentId: secondEmployment.id, typeCode: code });
  const setEnabled = (enabled: boolean) => admin.mutate("setTypeEnabled", { code, enabled });
  const setCardinality = (assignmentCardinality: Cardinality) =>
    admin.mutate("updateType", { code, patch: { assignmentCardinality } });

  await expectError(
    await assignSecond(),
    409,
    DirectoryErrorCode.OrganizationResponsibilityAssignmentCardinalityConflict,
  );
  expect((await setCardinality(Cardinality.Multiple)).status).toBe(200);
  expect(await db.select({ openCardinality: assignments.openCardinality }).from(assignments)).toEqual([
    { openCardinality: Cardinality.Multiple },
  ]);
  const second = await admin.createAssignment(secondEmployment.id);
  await expectError(await assignSecond(), 409, DirectoryErrorCode.OrganizationResponsibilityAssignmentDuplicateOpen);
  expect((await admin.mutate("pauseAssignment", { id: second })).status).toBe(200);
  await expectError(
    await setCardinality(Cardinality.Single),
    409,
    DirectoryErrorCode.OrganizationResponsibilityTypeCardinalityConflict,
  );
  await expectError(await setEnabled(false), 409, DirectoryErrorCode.OrganizationResponsibilityTypeHasOpenAssignments);

  expect((await admin.mutate("endAssignment", { id: second })).status).toBe(200);
  const third = await admin.createAssignment(secondEmployment.id);
  expect((await admin.mutate("endAssignment", { id: third })).status).toBe(200);
  expect((await setCardinality(Cardinality.Single)).status).toBe(200);
  expect(
    await db
      .select({ id: assignments.id, openCardinality: assignments.openCardinality })
      .from(assignments)
      .orderBy(assignments.id),
  ).toEqual([
    { id: first, openCardinality: Cardinality.Single },
    { id: second, openCardinality: null },
    { id: third, openCardinality: null },
  ]);

  expect((await admin.mutate("endAssignment", { id: first })).status).toBe(200);
  expect(await readAdminResult(await setEnabled(false))).toEqual({ changed: true, result: null });
  expect(await readAdminResult(await setEnabled(false))).toEqual({ changed: false, result: null });
  await expectError(await assignSecond(), 409, DirectoryErrorCode.OrganizationResponsibilityTypeUnavailable);
  expect(await readAdminResult(await admin.assignment(first))).toMatchObject({
    type: { code, name, enabled: false, assignmentCardinality: Cardinality.Single },
  });
  expect(await readAdminResult(await setEnabled(true))).toEqual({ changed: true, result: null });
  expect(await readAdminResult(await setEnabled(true))).toEqual({ changed: false, result: null });
  await admin.createAssignment(secondEmployment.id);

  const audits = await db
    .select({ action: auditLogs.action, details: auditLogs.details })
    .from(auditLogs)
    .where(eq(auditLogs.targetType, "organization_responsibility_type"))
    .orderBy(auditLogs.id);
  expect(audits).toMatchObject([
    { action: "admin.organization_responsibility_type.create", details: { changed: true } },
    {
      action: "admin.organization_responsibility_type.update",
      details: {
        before: { assignmentCardinality: Cardinality.Single },
        after: { assignmentCardinality: Cardinality.Multiple },
      },
    },
    {
      action: "admin.organization_responsibility_type.update",
      details: {
        before: { assignmentCardinality: Cardinality.Multiple },
        after: { assignmentCardinality: Cardinality.Single },
      },
    },
    { action: "admin.organization_responsibility_type.disable", details: { changed: true } },
    { action: "admin.organization_responsibility_type.disable", details: { changed: false } },
    { action: "admin.organization_responsibility_type.enable", details: { changed: true } },
    { action: "admin.organization_responsibility_type.enable", details: { changed: false } },
  ]);
});

test("expands name and order changes into User Document rebuilds and passes readiness", async () => {
  const { db } = getHarness();
  const { employment, user } = await seedEndpoints();
  const admin = adminClient();
  const publication = createUserDocumentPublicationFixture(db);
  const countOutbox = () => db.$count(userDocumentOutboxEntries);
  const update = async (patch: object) => expect((await admin.mutate("updateType", { code, patch })).status).toBe(200);
  const facts = async () => {
    const record = await publication.facts.read(user.subjectIdentifier);
    if (record.kind !== "document") throw new Error("Missing published User Document");
    return record.facts.employments[0]?.responsibilities.map(({ type }) => type);
  };

  expect((await admin.mutate("createType", typeInput)).status).toBe(200);
  await admin.createAssignment(employment.id);
  await admin.createAssignment(employment.id, "head");
  expect(await publication.publishPending()).toEqual([user.id]);
  expect(await facts()).toEqual([
    { code, name },
    { code: "head", name: "负责人" },
  ]);

  const initialCount = await countOutbox();
  await update({ description: "说明", assignmentCardinality: Cardinality.Multiple });
  expect(await countOutbox()).toBe(initialCount);
  expect(await publication.publishPending()).toEqual([]);
  expect(await readAdminResult(await admin.listTypes())).toMatchObject([
    { code, description: "说明", assignmentCardinality: Cardinality.Multiple },
    { code: "head" },
    { code: "supervising" },
  ]);

  await update({ name: "安全责任人" });
  expect(await countOutbox()).toBe(initialCount + 1);
  expect(await publication.publishPending()).toEqual([user.id]);
  expect(await facts()).toEqual([
    { code, name: "安全责任人" },
    { code: "head", name: "负责人" },
  ]);

  await update({ displayOrder: 30 });
  expect(await countOutbox()).toBe(initialCount + 2);
  expect(await publication.publishPending()).toEqual([user.id]);
  expect(await facts()).toEqual([
    { code: "head", name: "负责人" },
    { code, name: "安全责任人" },
  ]);
  expect(await readAdminResult(await admin.listTypes())).toMatchObject([
    { code: "head" },
    { code: "supervising" },
    { code, displayOrder: 30 },
  ]);
  expect(
    await createCurrentUserDocumentPostgresReadiness({
      db,
      clock: { nowDate: () => now },
      config: { buildBatchSize: 10 },
    }).verify({ batchSize: 2 }),
  ).toMatchObject({ status: "passed" });
});

test("resume waits for the type lock before acquiring the assignment lock", async () => {
  const { db, sql } = getHarness();
  const { employment } = await seedEndpoints();
  const admin = adminClient();
  expect((await admin.mutate("createType", typeInput)).status).toBe(200);
  const id = await admin.createAssignment(employment.id);
  expect((await admin.mutate("pauseAssignment", { id })).status).toBe(200);

  let resumed: Promise<Response> | undefined;
  try {
    await db.transaction(async (tx) => {
      await tx.select({ id: types.id }).from(types).where(eq(types.code, code)).for("update");
      resumed = admin.mutate("resumeAssignment", { id });
      await waitForPostgresLock(sql, "organization_responsibility_type");
      const locked = await tx
        .select({ id: assignments.id })
        .from(assignments)
        .where(eq(assignments.id, id))
        .for("update", { noWait: true });
      expect(locked).toEqual([{ id }]);
      await tx.update(types).set({ enabled: false }).where(eq(types.code, code));
    });
  } finally {
    if (resumed !== undefined) {
      await expectError(await resumed, 409, DirectoryErrorCode.OrganizationResponsibilityTypeUnavailable);
    }
  }
  expect((await db.select({ status: assignments.status }).from(assignments)).map(({ status }) => status)).toEqual([
    Status.Pause,
  ]);
});

test("PostgreSQL enforces open cardinality, type references and both unique slots", async () => {
  const { db } = getHarness();
  await seedOrganizationResponsibilityType(db, typeInput);
  const multiple = "reviewer";
  await seedOrganizationResponsibilityType(db, {
    ...typeInput,
    code: multiple,
    assignmentCardinality: Cardinality.Multiple,
  });
  const row = {
    employmentId: 1,
    targetOrganizationId: 1,
    startTime: now,
    status: Status.Enable,
    typeCode: code,
    openCardinality: Cardinality.Single,
  };
  const insert = (patch: Partial<typeof assignments.$inferInsert> = {}) =>
    db.insert(assignments).values({ ...row, ...patch });
  const reject = async (patch: Partial<typeof assignments.$inferInsert>, pgCode: string, constraint: string) => {
    const failure = await captureRejection(insert(patch));
    expect(extractPostgresError(failure)).toEqual({ code: pgCode, constraint });
  };
  await reject({ openCardinality: null }, "23514", "organization_responsibility_assignment_open_cardinality_check");
  await reject(
    { status: Status.Disable, endTime: now },
    "23514",
    "organization_responsibility_assignment_open_cardinality_check",
  );
  await reject({ openCardinality: Cardinality.Multiple }, "23503", "org_resp_assignment_open_cardinality_fkey");
  await reject(
    { typeCode: "missing", status: Status.Disable, endTime: now, openCardinality: null },
    "23503",
    "org_resp_assignment_type_code_fkey",
  );
  await insert();
  await reject({ employmentId: 2, status: Status.Pause }, "23505", "org_resp_assignment_open_single_unique_idx");

  const reviewer = { typeCode: multiple, openCardinality: Cardinality.Multiple };
  await insert(reviewer);
  await insert({ ...reviewer, employmentId: 2 });
  await reject({ ...reviewer, status: Status.Pause }, "23505", "org_resp_assignment_open_multiple_unique_idx");
  const failedCascade = await captureRejection(
    db.update(types).set({ assignmentCardinality: Cardinality.Single }).where(eq(types.code, multiple)),
  );
  expect(extractPostgresError(failedCascade)).toEqual({
    code: "23505",
    constraint: "org_resp_assignment_open_single_unique_idx",
  });
  expect(
    await db
      .select({ openCardinality: assignments.openCardinality })
      .from(assignments)
      .where(eq(assignments.typeCode, multiple)),
  ).toEqual([{ openCardinality: Cardinality.Multiple }, { openCardinality: Cardinality.Multiple }]);
});
