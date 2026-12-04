import { describe, expect, mock, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { AdminMutationCommittedError } from "@backend/directory/admin/mutation";
import type { createAdminAuthorizationPolicy } from "@backend/directory/authorization/admin";
import { EmploymentAlreadyExistsError, EmploymentNotEditableError } from "@backend/directory/domain/employment/errors";
import {
  bindChangeEmploymentAvailabilityParticipants,
  bindCreateEmploymentParticipants,
  bindEndEmploymentParticipants,
  bindManagePrimaryEmploymentParticipants,
  bindTransferEmploymentParticipants,
  bindUpdateEmploymentParticipants,
  createChangeEmploymentAvailabilityUseCase,
  createCreateEmploymentUseCase,
  createEndEmployment,
  createManagePrimaryEmploymentUseCase,
  createTransferEmploymentUseCase,
  createUpdateEmploymentUseCase,
} from "@backend/directory/employment/admin-commands";
import { createEmploymentService } from "@backend/directory/employment/admin-queries";
import { EmploymentAdminPaginationQueryDtoSchema } from "@backend/directory/employment/admin-schema";
import {
  bindManageOrganizationResponsibilityAssignmentLifecycleParticipants,
  createManageOrganizationResponsibilityAssignmentLifecycleUseCase,
} from "@backend/directory/organization-responsibility/admin-commands";
import { createSubjectAccessBarrier } from "@backend/identity/subject-access";
import { createSubjectAccessLifecycle } from "@backend/identity/subject-access/lifecycle";
import { createInMemorySubjectAccessStore } from "@backend/identity/subject-access/testing";
import type { AuditLogWriter } from "@backend/platform/db/audit";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import {
  organizationResponsibilityAssignments as assignments,
  auditLogs,
  employments,
  organizations,
  positions,
  subjectAccessTransitions,
  userDocumentOutboxEntries,
  userDocumentRebuildStates,
  users,
} from "@backend/platform/db/schema/public";
import { createSubjectAccessTransitionRepository } from "@backend/platform/db/subject-access-transition";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedEmployment, seedOrganization, seedPosition, seedUser } from "@backend/platform/db/testing/seed";
import { createErrorHandler } from "@backend/platform/http/middlewares/error-handler";
import { BadRequestError } from "@backend/platform/runtime/errors";
import type { SourceTx, TransactionContext } from "@backend/platform/unit-of-work";
import { mapUnitOfWork } from "@backend/platform/unit-of-work";
import { createAdminApiRepositories } from "@backend/surfaces/admin/composition/repositories";
import type { AdminApiTxPorts } from "@backend/surfaces/admin/composition/tx";
import { createAdminApiUseCases } from "@backend/surfaces/admin/composition/use-cases";
import { createEmploymentAdapter } from "@backend/surfaces/admin/routes/admin/employment/employment.adapter";
import { withTestFullOrganizationResponsibilityAuthorization } from "@backend/surfaces/admin/testing/admin-authorization";
import {
  mountAdminRpc,
  readAdminError,
  readAdminResult,
  requestAdminMutation,
  requestAdminQuery,
} from "@backend/surfaces/admin/testing/admin-rpc";
import {
  OrganizationResponsibilityAssignmentStatus as AssignmentStatus,
  EmploymentStatus,
  OrganizationResponsibilityTypeCode,
  OrganizationStatus,
  PositionStatus,
  UserStatus,
  UserType,
} from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { eq, like, notInArray, notLike } from "drizzle-orm";
import { Hono } from "hono";
import {
  createDocumentCommandUnitOfWork,
  createTestAdminPolicy,
  createTestSourceCommandDependencies,
  failAfter,
  hrFixtureUsernamePrefix,
  seedHrActor,
} from "../support/admin-harness";
import { waitForPostgresLock } from "../support/postgres-lock";
import { expectCompletedUserDocumentSources } from "../support/user-document-workflow";

const getHarness = useDrizzlePostgresTestHarness();
const now = new Date("2026-09-06T16:00:00Z");
const today = "2026-09-07";
const createInput = { username: "holder", orgCode: "ORG", posCode: "POS" };

function transferInput(employmentId: number, isPrimary: boolean, newPosCode = "DEST") {
  return { employmentId, newOrgCode: "ORG", newPosCode, isPrimary };
}

function seedDestination() {
  return seedPosition(getHarness().db, { posCode: "DEST", posName: "Destination" });
}

type EmploymentTx = TransactionContext<AdminApiTxPorts>;

function auditFailure(tx: EmploymentTx, error: Error, action?: string) {
  return {
    ...tx,
    auditService: {
      ...tx.auditService,
      recordAuditLog: failAfter(
        tx.auditService.recordAuditLog,
        error,
        (input) => action === undefined || input.action === action,
      ),
    },
  };
}

function invalidationFailure(tx: EmploymentTx, error: Error) {
  return {
    ...tx,
    userDocumentInvalidation: { recordChanges: failAfter(tx.userDocumentInvalidation.recordChanges, error) },
  };
}

function failAudit(writer: AuditLogWriter, error: Error, action?: string): AuditLogWriter {
  return {
    recordAuditLog: failAfter(writer.recordAuditLog, error, (input) => action === undefined || input.action === action),
  };
}

function beforeAudit<Participants extends { auditLogWriter: AuditLogWriter }>(
  bind: (tx: SourceTx) => Participants,
  wait: () => Promise<void>,
) {
  return (tx: SourceTx) => {
    const participants = bind(tx);
    return {
      ...participants,
      auditLogWriter: {
        async recordAuditLog(input: Parameters<AuditLogWriter["recordAuditLog"]>[0]) {
          await wait();
          await participants.auditLogWriter.recordAuditLog(input);
        },
      },
    };
  };
}

function holdEmploymentLock(employmentId: number) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const blocker = getHarness().sql.begin(async (tx) => {
    await tx`select id from employment where id = ${employmentId} for update`;
    entered.resolve();
    await release.promise;
  });
  return { locked: Promise.race([entered.promise, blocker]), release, blocker };
}

function commands(
  decorate: (tx: EmploymentTx) => AdminApiTxPorts = (tx) => tx,
  {
    prepareRepairError,
    revocationError,
    subjectIdentifier,
    bindAvailability,
    bindCreate,
    bindEnd,
    bindPrimary,
    bindTransfer,
    bindUpdate,
    bindAssignment,
    afterDocumentChange,
    clock = { nowDate: () => now },
  }: {
    prepareRepairError?: Error;
    revocationError?: Error;
    subjectIdentifier?: string;
    bindAvailability?: typeof bindChangeEmploymentAvailabilityParticipants;
    bindCreate?: typeof bindCreateEmploymentParticipants;
    bindEnd?: typeof bindEndEmploymentParticipants;
    bindPrimary?: typeof bindManagePrimaryEmploymentParticipants;
    bindTransfer?: typeof bindTransferEmploymentParticipants;
    bindUpdate?: typeof bindUpdateEmploymentParticipants;
    bindAssignment?: typeof bindManageOrganizationResponsibilityAssignmentLifecycleParticipants;
    afterDocumentChange?: () => void;
    clock?: { nowDate: () => Date };
  } = {},
) {
  const enqueueRebuildJobs = mock(async () => ({ enqueued: 1, jobIds: ["employment-job"] }));
  const uow = mapUnitOfWork(
    createDocumentCommandUnitOfWork({ sourceDb: getHarness().db, clock, enqueueRebuildJobs }),
    decorate,
  );
  const repositories = createAdminApiRepositories(getHarness().db);
  const store = createInMemorySubjectAccessStore(
    subjectIdentifier
      ? [
          {
            version: 1,
            subjectIdentifier,
            state: "enabled",
            transitionId: randomUUID(),
            updatedAt: now.toISOString(),
          },
        ]
      : [],
  );
  const random = { uuid: randomUUID };
  const barrier = createSubjectAccessBarrier({ clock, random, store });
  const revokeUserSessions = mock(async () => {
    if (revocationError) throw revocationError;
  });
  const sourceDependencies = createTestSourceCommandDependencies({
    sourceDb: getHarness().db,
    clock,
    enqueueRebuildJobs,
  });
  const source = {
    ...sourceDependencies,
    async recordUserDocumentChanges(...args: Parameters<typeof sourceDependencies.recordUserDocumentChanges>) {
      await sourceDependencies.recordUserDocumentChanges(...args);
      afterDocumentChange?.();
    },
  };
  const useCases = createAdminApiUseCases({
    clock,
    source,
    unitOfWork: uow,
    userReader: repositories.user,
    sessionRevocation: { prepareUserSessionRevocation: async () => ({ revoke: revokeUserSessions }) },
    subjectAccessLifecycle: createSubjectAccessLifecycle({
      barrier: prepareRepairError
        ? {
            ...barrier,
            prepareRepair: async () => {
              throw prepareRepairError;
            },
          }
        : barrier,
      logger: { warn: mock(() => undefined) },
      random,
      transitionIntent: createSubjectAccessTransitionRepository(getHarness().db),
    }),
  });
  const { employment, organizationResponsibility } = useCases;
  return {
    revokeUserSessions,
    enqueueRebuildJobs,
    availability: bindAvailability
      ? createChangeEmploymentAvailabilityUseCase(source, bindAvailability)
      : employment.changeEmploymentAvailability,
    create: bindCreate ? createCreateEmploymentUseCase(source, bindCreate) : employment.createEmployment,
    end: bindEnd ? createEndEmployment(source, bindEnd) : employment.endEmployment,
    primary: bindPrimary
      ? createManagePrimaryEmploymentUseCase(source, bindPrimary)
      : employment.managePrimaryEmployment,
    resign: employment.resignUser,
    transfer: bindTransfer ? createTransferEmploymentUseCase(source, bindTransfer) : employment.transferEmployment,
    update: bindUpdate ? createUpdateEmploymentUseCase(source, bindUpdate) : employment.updateEmployment,
    profile: createEmploymentService({
      employmentRepository: repositories.employment,
      roleRepository: repositories.role,

      roleAssignmentResolver: { resolveEffectiveRoles: async () => new Map() },
    }),
    assignment: withTestFullOrganizationResponsibilityAuthorization(
      bindAssignment
        ? createManageOrganizationResponsibilityAssignmentLifecycleUseCase(source, bindAssignment)
        : organizationResponsibility.manageAssignmentLifecycle,
    ),
  };
}

async function employmentApp(subject: ReturnType<typeof commands>, actorUserId: number, scopedOrganizationId?: number) {
  const db = getHarness().db;
  const scopedActor = scopedOrganizationId === undefined ? undefined : await seedHrActor(db, [scopedOrganizationId]);
  const policy = createTestAdminPolicy(db);
  const adapter = createEmploymentAdapter({
    employmentService: subject.profile,
    createEmployment: subject.create,
    transferEmployment: subject.transfer,
    updateEmployment: subject.update,
    changeEmploymentAvailability: subject.availability,
    endEmployment: subject.end,
    managePrimaryEmployment: subject.primary,
    resignUser: subject.resign,
  });
  const app = new Hono<{
    Variables: {
      adminAuthorizationPolicy: ReturnType<typeof createAdminAuthorizationPolicy>;
      userId: number;
      username: string;
      userDetailDto: { roles: string[] };
    };
  }>();
  app.use("*", async (context, next) => {
    context.set("userId", scopedActor?.userId ?? actorUserId);
    context.set("username", scopedActor?.username ?? "actor");
    context.set("userDetailDto", { roles: scopedActor?.roles ?? ["iam:admin"] });
    context.set("adminAuthorizationPolicy", policy);
    await next();
  });
  app.onError(createErrorHandler({ error: mock(), warn: mock(), info: mock() }));
  mountAdminRpc(app, { employment: adapter.employmentAdminRouter });
  return app;
}

async function employmentAuthorization(organizationId: number, scoped: boolean) {
  const db = getHarness().db;
  const policy = createTestAdminPolicy(db);
  return await policy.getEmploymentAuthorization(
    scoped ? await seedHrActor(db, [organizationId]) : { userId: 99, username: "actor", roles: ["iam:admin"] },
  );
}

async function seedVacancy() {
  const { db } = getHarness();
  const [user, org, position] = await Promise.all([
    seedUser(db, { username: "holder", name: "Holder", userType: UserType.Formal }),
    seedOrganization(db, { orgCode: "ORG", orgName: "Org" }),
    seedPosition(db, { posCode: "POS", posName: "Position" }),
  ]);
  const value = {
    userId: user.id,
    orgId: org.id,
    posId: position.id,
    startTime: "2026-01-01",
    status: EmploymentStatus.Enable,
  };
  return { user, org, position, value };
}

async function seed() {
  const fixture = await seedVacancy();
  const employment = await seedEmployment(getHarness().db, fixture.value);
  return { ...fixture, employment, employmentId: employment.id };
}
async function seedAssignments(employmentId: number, targetOrganizationId: number) {
  return await getHarness()
    .db.insert(assignments)
    .values([
      {
        employmentId,
        targetOrganizationId,
        typeCode: OrganizationResponsibilityTypeCode.Head,
        status: AssignmentStatus.Enable,
        startTime: new Date("2026-01-01T00:00:00Z"),
      },
      {
        employmentId,
        targetOrganizationId,
        typeCode: OrganizationResponsibilityTypeCode.Supervising,
        status: AssignmentStatus.Enable,
        startTime: new Date("2026-01-01T00:00:00Z"),
      },
    ])
    .returning();
}
async function facts() {
  return {
    users: await getHarness()
      .db.select()
      .from(users)
      .where(notLike(users.username, `${hrFixtureUsernamePrefix}%`))
      .orderBy(users.id),
    employments: await getHarness()
      .db.select()
      .from(employments)
      .where(
        notInArray(
          employments.userId,
          getHarness()
            .db.select({ id: users.id })
            .from(users)
            .where(like(users.username, `${hrFixtureUsernamePrefix}%`)),
        ),
      )
      .orderBy(employments.id),
    assignments: await getHarness().db.select().from(assignments).orderBy(assignments.id),
    audits: await getHarness().db.select().from(auditLogs).orderBy(auditLogs.id),
    dirty: await getHarness().db.select().from(userDocumentRebuildStates),
    outbox: await getHarness().db.select().from(userDocumentOutboxEntries).orderBy(userDocumentOutboxEntries.id),
  };
}

describe("Employment lifecycle reads through production PostgreSQL", () => {
  test("filters users independently from broad employment keywords before counting and paging", async () => {
    const fixture = await seed();
    const otherUser = await seedUser(getHarness().db, {
      username: "other_account%7",
      name: "Other User",
      userType: UserType.Formal,
    });
    await seedEmployment(getHarness().db, { ...fixture.value, userId: otherUser.id });
    const repository = createAdminApiRepositories(getHarness().db).employment;
    const search = (userText: string, exactConditions = {}) =>
      repository.searchEmploymentsFuzzyForAdminPaged(
        EmploymentAdminPaginationQueryDtoSchema.parse({
          pageNum: 1,
          pageSize: 1,
          conditions: { fuzzyConditions: { userText }, exactConditions },
        }),
      );
    const holder = await search(" HOLder ");
    expect(holder.total).toBe(1);
    expect(holder.rows.map((row) => row.id)).toEqual([fixture.employmentId]);
    for (const text of ["ORG", "Position", String(fixture.employmentId)]) {
      const page = await search(text);
      expect(page.total).toBe(0);
      expect(page.rows).toEqual([]);
    }
    const excluded = await search("holder", { isPrimary: true });
    expect(excluded.total).toBe(0);
    for (const text of ["%", "_"]) {
      const literal = await search(text);
      expect(literal.total).toBe(1);
      expect(literal.rows[0]?.user.username).toBe(otherUser.username);
    }
    const outsideScope = await repository.searchEmploymentsFuzzyForAdminPaged(
      EmploymentAdminPaginationQueryDtoSchema.parse({
        pageNum: 1,
        pageSize: 1,
        conditions: { fuzzyConditions: { userText: "holder" }, exactConditions: {} },
      }),
      { organizationIds: [] },
    );
    expect(outsideScope.total).toBe(0);
    const broad = await repository.searchEmploymentsFuzzyForAdminPaged({
      pageNum: 1,
      pageSize: 1,
      conditions: { fuzzyConditions: { text: "ORG" }, exactConditions: {} },
    });
    expect(broad.total).toBe(2);
    expect(broad.rows).toHaveLength(1);
    const blank = await search("  ");
    expect(blank.total).toBe(2);
  });

  test.each([
    {
      name: "paused parents",
      organizationStatus: OrganizationStatus.Pause,
      positionStatus: PositionStatus.Pause,
      isDelete: false,
    },
    {
      name: "disabled parents",
      organizationStatus: OrganizationStatus.Disable,
      positionStatus: PositionStatus.Disable,
      isDelete: false,
    },
    {
      name: "soft-deleted parents",
      organizationStatus: OrganizationStatus.Enable,
      positionStatus: PositionStatus.Enable,
      isDelete: true,
    },
  ])("returns $name without hiding lifecycle facts", async ({ organizationStatus, positionStatus, isDelete }) => {
    const fixture = await seed();
    const [organization] = await getHarness()
      .db.update(organizations)
      .set({ status: organizationStatus, isDelete })
      .where(eq(organizations.id, fixture.org.id))
      .returning();
    const [position] = await getHarness()
      .db.update(positions)
      .set({ status: positionStatus, isDelete })
      .where(eq(positions.id, fixture.position.id))
      .returning();

    if (!fixture.employment || !organization || !position) throw new Error("Expected seeded lifecycle records");
    const repository = createAdminApiRepositories(getHarness().db).employment;
    expect(await repository.getEmploymentLifecycleContextById(fixture.employment.id)).toEqual({
      employment: fixture.employment,
      organization,
      position,
    });
  });
});

function updateEmploymentRequest(
  app: Awaited<ReturnType<typeof employmentApp>>,
  id: number,
  data: Record<string, unknown>,
) {
  return requestAdminMutation(app, "admin.employment.update", { id, data });
}

async function expectEmploymentDetail(
  app: Awaited<ReturnType<typeof employmentApp>>,
  id: number,
  detail: Record<string, unknown>,
) {
  const response = await requestAdminQuery(app, "admin.employment.detail", { id });
  expect(response.status).toBe(200);
  expect(await readAdminResult(response)).toMatchObject(detail);
}

describe("Employment period edits through production PostgreSQL UnitOfWork", () => {
  test.each([
    { input: { startTime: "2026-09-08", endTime: "2026-09-10" }, calculated: EmploymentStatus.Pending },
    { input: { startTime: today, endTime: "2026-09-08" }, calculated: EmploymentStatus.Enable },
    { input: { startTime: "2026-09-01", endTime: today }, calculated: EmploymentStatus.Disable },
  ])(`calculates state for every open Employment with period %#`, async ({ input, calculated }) => {
    const fixture = await seed();
    const app = await employmentApp(commands(), fixture.user.id);
    for (const status of [EmploymentStatus.Enable, EmploymentStatus.Pending, EmploymentStatus.Pause] as const) {
      const position = await seedPosition(getHarness().db, {
        posCode: `EDIT-${status}`,
        posName: "Date edit",
      });
      const employment = await seedEmployment(getHarness().db, {
        ...fixture.value,
        posId: position.id,
        startTime: status === EmploymentStatus.Pending ? "2026-10-01" : "2026-01-01",
        status,
      });
      const response = await updateEmploymentRequest(app, employment.id, input);
      expect(response.status).toBe(200);
      const expectedStatus =
        status === EmploymentStatus.Pause && calculated !== EmploymentStatus.Disable
          ? EmploymentStatus.Pause
          : calculated;
      await expectEmploymentDetail(app, employment.id, { ...input, status: expectedStatus });
    }
  });

  test(`rejects invalid, concealed, and ended period updates before side effects`, async () => {
    const fixture = await seed();
    const id = fixture.employmentId;
    const subject = commands();
    const full = await employmentApp(subject, fixture.user.id);
    const outside = await employmentApp(subject, fixture.user.id, (await seedOrganization(getHarness().db)).id);
    await seedAssignments(id, fixture.org.id);
    const before = await facts();
    for (const [input, schemaRejected] of [
      [{ startTime: "2026-02-30" }, true],
      [{ startTime: "2026-09-02", endTime: "2026-09-02" }, false],
      [{ startTime: "2026-09-03", endTime: "2026-09-02" }, false],
      [{ endTime: fixture.employment.startTime }, false],
    ] as const) {
      const invalid = await updateEmploymentRequest(full, id, { ...input, description: "Do not write" });
      expect(invalid.status).toBe(schemaRejected ? 400 : 400);
    }
    for (const attemptedId of [id, id + 100]) {
      const denied = await updateEmploymentRequest(outside, attemptedId, { endTime: today });
      expect(denied.status).toBe(404);
    }
    expect(await facts()).toEqual(before);
    await subject.end.execute({ employmentId: id });
    const ended = await facts();
    const response = await updateEmploymentRequest(full, id, { startTime: null, endTime: null });
    expect(response.status).toBe(409);
    expect(await facts()).toEqual(ended);
  });

  test(`clears dates and never restores a responsibility paused by a date edit`, async () => {
    const fixture = await seed();
    const id = fixture.employmentId;
    const outside = await seedOrganization(getHarness().db, { orgCode: "OUTSIDE", orgName: "Outside HR" });
    const children = await seedAssignments(id, outside.id);
    await getHarness()
      .db.update(assignments)
      .set({ status: AssignmentStatus.Pause })
      .where(eq(assignments.id, children[1]!.id));
    const app = await employmentApp(commands(), fixture.user.id, fixture.org.id);
    const future = await updateEmploymentRequest(app, id, { startTime: "2026-09-08", endTime: "2026-09-09" });
    expect(future.status).toBe(200);
    await expectEmploymentDetail(app, id, { status: EmploymentStatus.Pending });
    const deferred = await facts();
    expect(deferred.assignments.map(({ status }) => status)).toEqual([AssignmentStatus.Pause, AssignmentStatus.Pause]);
    expect(deferred.audits.map(({ action, targetId, eventTime }) => ({ action, targetId, eventTime }))).toEqual([
      { action: "admin.organization_responsibility_assignment.pause", targetId: children[0]!.id, eventTime: now },
      { action: "admin.employment.update", targetId: id, eventTime: now },
    ]);
    await expectCompletedUserDocumentSources(getHarness().db, fixture.user.id, [
      "employment",
      "organization-responsibility-assignment",
    ]);

    const clearEnd = await updateEmploymentRequest(app, id, { endTime: null });
    expect(clearEnd.status).toBe(200);
    await expectEmploymentDetail(app, id, { startTime: "2026-09-08", endTime: null, status: EmploymentStatus.Pending });
    const clearStart = await updateEmploymentRequest(app, id, { startTime: null });
    expect(clearStart.status).toBe(200);
    await expectEmploymentDetail(app, id, { startTime: null, endTime: null, status: EmploymentStatus.Enable });
    const after = await facts();
    expect(after.assignments).toEqual(deferred.assignments);
    const noop = await updateEmploymentRequest(app, id, { startTime: null, endTime: null });
    expect(noop.status).toBe(200);
    const result = { changed: false, result: null };
    expect(await readAdminResult(noop)).toMatchObject(result);
    expect(await facts()).toEqual(after);
  });

  test(`HR edit ends an in-scope Employment and uses the submitted start and actual cutoff day`, async () => {
    const fixture = await seed();
    const id = fixture.employmentId;
    await getHarness().db.update(employments).set({ isPrimary: true }).where(eq(employments.id, id));
    const children = await seedAssignments(id, fixture.org.id);
    await getHarness()
      .db.update(assignments)
      .set({ status: AssignmentStatus.Pause })
      .where(eq(assignments.id, children[1]!.id));
    const app = await employmentApp(commands(), fixture.user.id, fixture.org.id);

    const response = await updateEmploymentRequest(app, id, {
      startTime: "2026-08-30",
      endTime: "2026-09-03",
      description: "Final note",
    });
    expect(response.status).toBe(200);
    const payload = await readAdminResult(response);
    const result = { changed: true, result: null };
    expect(payload).toMatchObject(result);
    await expectEmploymentDetail(app, id, {
      status: EmploymentStatus.Disable,
      isPrimary: false,
      startTime: "2026-08-30",
      endTime: today,
      description: "Final note",
      allowedActions: { editPeriod: { allowed: false } },
    });
    const after = await facts();
    expect(after.assignments.map(({ status, endTime }) => ({ status, endTime }))).toEqual([
      { status: AssignmentStatus.Disable, endTime: now },
      { status: AssignmentStatus.Disable, endTime: now },
    ]);
    const [actor] = await getHarness()
      .db.select()
      .from(users)
      .where(like(users.username, `${hrFixtureUsernamePrefix}%`));
    expect(actor).toBeDefined();
    expect(after.audits.find(({ action }) => action === "admin.employment.update")).toMatchObject({
      actorUserId: actor?.id,
      actorUsername: actor?.username,
      details: {
        fromStatus: EmploymentStatus.Enable,
        toStatus: EmploymentStatus.Disable,
        previousPeriod: { startTime: fixture.employment.startTime, endTime: null },
        finalPeriod: { startTime: "2026-08-30", endTime: today },
      },
    });
    await expectCompletedUserDocumentSources(getHarness().db, fixture.user.id, [
      "employment",
      "organization-responsibility-assignment",
    ]);
  });

  test("A note edit leaves an overdue Enable Employment and its responsibilities unchanged", async () => {
    const fixture = await seed();
    const id = fixture.employmentId;
    await getHarness().db.update(employments).set({ endTime: today }).where(eq(employments.id, id));
    await seedAssignments(id, fixture.org.id);
    const app = await employmentApp(commands(), fixture.user.id);
    const before = await facts();

    const note = await updateEmploymentRequest(app, id, { description: "Overdue note" });
    expect(note.status).toBe(200);
    await expectEmploymentDetail(app, id, {
      status: EmploymentStatus.Enable,
      endTime: today,
      description: "Overdue note",
    });
    const after = await facts();
    expect(after.assignments).toEqual(before.assignments);
    expect(after.audits).toMatchObject([{ details: { patch: { description: "Overdue note" } } }]);

    const samePeriod = await updateEmploymentRequest(app, id, { endTime: today });
    expect(samePeriod.status).toBe(200);
    expect(await readAdminResult(samePeriod)).toMatchObject({ changed: false, result: null });
    expect(await facts()).toEqual(after);

    const changedPeriod = await updateEmploymentRequest(app, id, { startTime: "2026-09-01", endTime: today });
    expect(changedPeriod.status).toBe(200);
    await expectEmploymentDetail(app, id, { status: EmploymentStatus.Disable, endTime: today });
  });

  test("period edit rolls back Employment, selected responsibilities and publication at each failure site", async () => {
    const fixture = await seed();
    const id = fixture.employmentId;
    const children = await seedAssignments(id, fixture.org.id);
    const before = await facts();
    for (const stage of ["cascade", "audit", "outbox"] as const) {
      const sentinel = new Error(`period ${stage} failure`);
      const subject = commands(undefined, {
        bindUpdate(tx) {
          const participants = bindUpdateEmploymentParticipants(tx);
          const { responsibilityParentLifecycle, auditLogWriter } = participants;
          return {
            ...participants,
            responsibilityParentLifecycle: {
              ...responsibilityParentLifecycle,
              async endOpenAssignmentsForEmployment(input) {
                if (stage !== "cascade")
                  return await responsibilityParentLifecycle.endOpenAssignmentsForEmployment(input);
                await responsibilityParentLifecycle.endOpenAssignmentsForEmployment({
                  ...input,
                  selectedAssignments: input.selectedAssignments.filter(({ id }) => id === children[0]!.id),
                });
                throw sentinel;
              },
            },
            auditLogWriter:
              stage === "audit" ? failAudit(auditLogWriter, sentinel, "admin.employment.update") : auditLogWriter,
          };
        },
        afterDocumentChange() {
          if (stage === "outbox") throw sentinel;
        },
      });

      expect(
        await captureRejection(subject.update.execute({ employmentId: id, endTime: today, description: "Abort" })),
      ).toBe(sentinel);
      expect(await facts()).toEqual(before);
      expect(subject.enqueueRebuildJobs).not.toHaveBeenCalled();
    }
  });

  for (const command of ["pause", "end"] as const) {
    test(`A concurrent period edit rechecks Employment after ${command} commits`, async () => {
      const fixture = await seed();
      const id = fixture.employmentId;
      await seedAssignments(id, fixture.org.id);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const wait = async () => {
        entered.resolve();
        await release.promise;
      };
      const first = commands(undefined, {
        bindAvailability: beforeAudit(bindChangeEmploymentAvailabilityParticipants, wait),
        bindEnd: beforeAudit(bindEndEmploymentParticipants, wait),
      });
      const firstPending =
        command === "pause"
          ? first.availability.execute({ employmentId: id, command: "pause" })
          : first.end.execute({ employmentId: id });
      await Promise.race([entered.promise, firstPending]);
      const app = await employmentApp(commands(), fixture.user.id);
      const secondPending = updateEmploymentRequest(app, id, { startTime: today, endTime: null });
      try {
        await waitForPostgresLock(getHarness().sql, "employment");
      } finally {
        release.resolve();
        await Promise.allSettled([firstPending, secondPending]);
      }
      await firstPending;
      const response = await secondPending;
      expect(response.status).toBe(command === "pause" ? 200 : 409);
      await expectEmploymentDetail(
        app,
        id,
        command === "pause"
          ? { status: EmploymentStatus.Pause, startTime: today, endTime: null }
          : { status: EmploymentStatus.Disable, startTime: fixture.employment.startTime, endTime: today },
      );
      const after = await facts();
      expect(after.assignments.map(({ status }) => status)).toEqual(
        Array(2).fill(command === "pause" ? AssignmentStatus.Pause : AssignmentStatus.Disable),
      );
      expect(after.audits.filter(({ action }) => action === "admin.employment.update")).toHaveLength(
        command === "pause" ? 1 : 0,
      );
    });
  }

  test.each(["expired edit", "initially future edit", "resume"] as const)(
    "%s ends using the instant after acquiring the selected responsibility locks",
    async (command) => {
      const fixture = await seed();
      const id = fixture.employmentId;
      const children = await seedAssignments(id, fixture.org.id);
      if (command === "resume") {
        await getHarness()
          .db.update(employments)
          .set({ status: EmploymentStatus.Pause, endTime: today })
          .where(eq(employments.id, id));
      }
      await getHarness()
        .db.update(assignments)
        .set({ status: AssignmentStatus.Pause })
        .where(eq(assignments.id, children[0]!.id));
      const locked = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let instant = new Date("2026-09-07T15:59:59Z");
      const clock = { nowDate: () => instant };
      const subject = commands(undefined, { clock });
      const app = await employmentApp(subject, fixture.user.id);
      const otherTransaction = getHarness().sql.begin(async (tx) => {
        await tx`select id from organization_responsibility_assignment where id = ${children[1]!.id} for update`;
        locked.resolve();
        await release.promise;
        if (command === "resume")
          await tx`update organization_responsibility_assignment set start_time = ${instant.toISOString()} where id = ${children[1]!.id}`;
      });
      await Promise.race([locked.promise, otherTransaction]);
      const pending =
        command === "resume"
          ? requestAdminMutation(app, "admin.employment.resume", { id, expectedAncestorOrgCode: "ORG" })
          : updateEmploymentRequest(
              app,
              id,
              command === "initially future edit"
                ? { startTime: "2026-09-08", endTime: "2026-09-09" }
                : { endTime: today },
            );
      try {
        await waitForPostgresLock(getHarness().sql, "organization_responsibility_assignment");
        const lockedEmployment = await captureRejection(
          getHarness().sql.begin(async (tx) => {
            await tx`select id from employment where id = ${id} for update nowait`;
          }),
        );
        expect(extractPostgresError(lockedEmployment)?.code).toBe("55P03");
        instant = new Date(command === "initially future edit" ? "2026-09-08T16:00:00Z" : "2026-09-07T16:00:00Z");
      } finally {
        release.resolve();
        await Promise.allSettled([otherTransaction, pending]);
      }
      await otherTransaction;
      const response = await pending;
      expect(response.status).toBe(200);
      await expectEmploymentDetail(app, id, {
        status: EmploymentStatus.Disable,
        endTime: command === "initially future edit" ? "2026-09-09" : "2026-09-08",
      });
      const after = await facts();
      expect(after.assignments.map(({ status, endTime }) => ({ status, endTime }))).toEqual(
        Array(2).fill({ status: AssignmentStatus.Disable, endTime: instant }),
      );
      expect(after.audits.map(({ action, eventTime }) => ({ action, eventTime }))).toEqual([
        ...Array(2).fill({ action: "admin.organization_responsibility_assignment.end", eventTime: instant }),
        { action: command === "resume" ? "admin.employment.resume" : "admin.employment.update", eventTime: instant },
      ]);
    },
  );

  test("Period edit exposes required after-commit failure with the committed facts still readable", async () => {
    const fixture = await seed();
    const id = fixture.employmentId;
    const subject = commands(undefined, {
      bindUpdate(tx) {
        tx.afterCommit.required("employment-edit-required", () => {
          throw new Error("required propagation failure");
        });
        return bindUpdateEmploymentParticipants(tx);
      },
    });
    const app = await employmentApp(subject, fixture.user.id);
    const response = await updateEmploymentRequest(app, id, { startTime: "2026-09-09" });
    expect(response.status).toBe(500);
    expect(await readAdminError(response)).toMatchObject({ serviceCode: "ADMIN_MUTATION_COMMITTED" });
    await expectEmploymentDetail(app, id, { status: EmploymentStatus.Pending, startTime: "2026-09-09" });
    const after = await facts();
    expect(after.audits).toMatchObject([{ action: "admin.employment.update", details: { changed: true } }]);
    await expectCompletedUserDocumentSources(getHarness().db, fixture.user.id);
  });
});
describe("Employment mutations through production PostgreSQL UnitOfWork", () => {
  const tomorrow = "2026-09-08";

  async function command(
    app: Awaited<ReturnType<typeof employmentApp>>,
    operation: "pause" | "resume" | "end" | "transfer" | "setPrimary",
    id: number,
    data: Record<string, unknown> = {},
  ) {
    const input = operation === "transfer" ? { id, data } : { id, ...data };
    return requestAdminMutation(app, `admin.employment.${operation}`, input);
  }

  test.each([
    { startTime: tomorrow, endTime: null, target: EmploymentStatus.Pending },
    { startTime: today, endTime: tomorrow, target: EmploymentStatus.Enable },
    { startTime: "2026-09-01", endTime: today, target: EmploymentStatus.Disable },
  ])("pauses an open Employment and resumes it to state $target", async ({ startTime, endTime, target }) => {
    const fixture = await seedVacancy();
    const initiallyPending = target === EmploymentStatus.Pending;
    const row = await seedEmployment(getHarness().db, {
      ...fixture.value,
      startTime,
      endTime,
      isPrimary: true,
      status: initiallyPending ? EmploymentStatus.Pending : EmploymentStatus.Enable,
    });
    const id = row.id;
    if (!initiallyPending) await seedAssignments(id, fixture.org.id);
    const app = await employmentApp(commands(), fixture.user.id, fixture.org.id);
    if (initiallyPending) {
      const before = await facts();
      const rejected = await command(app, "resume", id, { expectedAncestorOrgCode: "ORG" });
      expect(rejected.status).toBe(409);
      expect(await facts()).toEqual(before);
    }

    const paused = await command(app, "pause", id);
    expect(paused.status).toBe(200);
    const afterPause = await facts();
    expect(afterPause.employments[0]).toMatchObject({
      status: EmploymentStatus.Pause,
      startTime,
      endTime,
      isPrimary: true,
    });
    expect(afterPause.assignments.every((item) => item.status === AssignmentStatus.Pause)).toBe(true);

    const resumed = await command(app, "resume", id, { expectedAncestorOrgCode: "ORG" });
    expect(resumed.status).toBe(200);
    const after = await facts();
    const ended = target === EmploymentStatus.Disable;
    expect(after.employments[0]).toMatchObject({ status: target, startTime, endTime, isPrimary: !ended });
    expect(
      after.assignments.every((item) => item.status === (ended ? AssignmentStatus.Disable : AssignmentStatus.Pause)),
    ).toBe(true);
    expect(after.audits.find((item) => item.action === "admin.employment.resume")?.details).toMatchObject({
      changed: true,
      fromStatus: EmploymentStatus.Pause,
      toStatus: target,
      previousPeriod: { startTime, endTime },
      finalPeriod: { startTime, endTime },
    });
    if (ended) {
      expect(after.audits).toContainEqual(
        expect.objectContaining({
          details: expect.objectContaining({ cause: { kind: "employment", action: "resume", employmentId: id } }),
        }),
      );
    }
    if (initiallyPending) {
      const end = await command(app, "end", id);
      expect(end.status).toBe(200);
      expect((await facts()).employments[0]).toMatchObject({
        status: EmploymentStatus.Disable,
        startTime: null,
        endTime: today,
        isPrimary: false,
      });
    }
  });

  test("transfers a Pending Employment immediately with an independent cutoff date", async () => {
    const fixture = await seedVacancy();
    const row = await seedEmployment(getHarness().db, {
      ...fixture.value,
      startTime: tomorrow,
      endTime: "2026-09-15",
      isPrimary: true,
      status: EmploymentStatus.Pending,
    });
    await seedDestination();
    const app = await employmentApp(commands(), fixture.user.id);
    const data = { newOrgCode: "ORG", newPosCode: "DEST", isPrimary: false };
    const before = await facts();
    for (const endTime of [today, "2026-09-06"]) {
      const invalid = await command(app, "transfer", row.id, { ...data, endTime });
      expect(invalid.status).toBe(400);
      expect(await facts()).toEqual(before);
    }
    const transferred = await command(app, "transfer", row.id, { ...data, endTime: tomorrow });
    expect(transferred.status).toBe(200);
    const after = await facts();
    expect(after.employments).toMatchObject([
      { id: row.id, status: EmploymentStatus.Disable, startTime: null, endTime: today, isPrimary: false },
      { status: EmploymentStatus.Enable, startTime: today, endTime: tomorrow, isPrimary: false },
    ]);
  });

  test("lets HR set an in-scope Pending Primary and includes it in resignation", async () => {
    const fixture = await seed();
    const position = await seedPosition(getHarness().db, { posCode: "SECOND", posName: "Second" });
    await getHarness().db.update(employments).set({ isPrimary: true }).where(eq(employments.id, fixture.employmentId));
    const pending = await seedEmployment(getHarness().db, {
      ...fixture.value,
      posId: position.id,
      startTime: tomorrow,
      status: EmploymentStatus.Pending,
    });
    const subject = commands();
    const app = await employmentApp(subject, fixture.user.id, fixture.org.id);
    const result = await command(app, "setPrimary", pending.id);
    expect(result.status).toBe(200);
    expect((await facts()).employments.map(({ isPrimary }) => isPrimary)).toEqual([false, true]);

    const resigned = await requestAdminMutation(app, "admin.employment.resignUser", { username: "holder" });
    expect(resigned.status).toBe(200);
    const after = await facts();
    expect(after.employments).toMatchObject([
      { status: EmploymentStatus.Disable, isPrimary: false, endTime: today },
      { status: EmploymentStatus.Disable, isPrimary: false, startTime: null, endTime: today },
    ]);
    expect(after.users[0]?.status).toBe(UserStatus.Disable);
  });

  test("conceals a Pending Employment outside HR scope without writing", async () => {
    const fixture = await seedVacancy();
    const row = await seedEmployment(getHarness().db, {
      ...fixture.value,
      startTime: tomorrow,
      status: EmploymentStatus.Pending,
    });
    const app = await employmentApp(commands(), fixture.user.id, (await seedOrganization(getHarness().db)).id);
    const before = await facts();
    const denied = await command(app, "pause", row.id);
    expect(denied.status).toBe(404);
    expect(await facts()).toEqual(before);
  });
  const periods = [
    { input: {}, startTime: today, endTime: null, status: EmploymentStatus.Enable },
    { input: { startTime: today }, startTime: today, endTime: null, status: EmploymentStatus.Enable },
    {
      input: { startTime: "2026-09-06", endTime: "2026-09-08" },
      startTime: "2026-09-06",
      endTime: "2026-09-08",
      status: EmploymentStatus.Enable,
    },
    {
      input: { startTime: "2026-09-08", endTime: null },
      startTime: "2026-09-08",
      endTime: null,
      status: EmploymentStatus.Pending,
    },
    {
      input: { startTime: null, endTime: "2026-09-08" },
      startTime: null,
      endTime: "2026-09-08",
      status: EmploymentStatus.Enable,
    },
  ];
  test.each(periods)("creates and reads the committed period %#", async ({ input, startTime, endTime, status }) => {
    const fixture = await seedVacancy();
    const app = await employmentApp(commands(), fixture.user.id);
    const response = await requestAdminMutation(app, "admin.employment.create", { ...createInput, ...input });
    const created = await readAdminResult(response);
    expect(response.status).toBe(200);
    const [row] = (await facts()).employments;
    const id = row!.id;
    const result = { changed: true, result: { id } };
    expect(created).toMatchObject(result);
    const detailResponse = await requestAdminQuery(app, "admin.employment.detail", { id });
    const detail = await readAdminResult(detailResponse);
    expect(detailResponse.status).toBe(200);
    const dates = { startTime, endTime, status };
    expect(detail).toMatchObject(dates);
    expect(row).toMatchObject(dates);
  });

  test("rejects malformed dates and invalid or expired periods without creating an Employment", async () => {
    const { user } = await seedVacancy();
    const app = await employmentApp(commands(), user.id);
    const before = await facts();
    for (const [period, status] of [
      [{ startTime: "2026-02-30" }, 400],
      [{ startTime: "0000-01-01" }, 400],
      [{ startTime: "2026-09-07T00:00:00Z" }, 400],
      [{ startTime: today, endTime: today }, 400],
      [{ startTime: "2026-09-08", endTime: today }, 400],
      [{ endTime: today }, 400],
      [{ endTime: "2026-09-06" }, 400],
    ] as const) {
      const response = await requestAdminMutation(app, "admin.employment.create", {
        ...createInput,
        ...period,
        isPrimary: true,
      });
      expect(response.status).toBe(status);
      expect(await facts()).toEqual(before);
    }
  });

  for (const scoped of [false, true]) {
    for (const status of [UserStatus.Enable, UserStatus.Pause, UserStatus.Disable]) {
      test(`New tenures by ${scoped ? "HR" : "Full"} respect User status ${status}`, async () => {
        const fixture = await seedVacancy();
        await getHarness().db.update(users).set({ status }).where(eq(users.id, fixture.user.id));
        const authorization = await employmentAuthorization(fixture.org.id, scoped);
        const subject = commands();
        const before = await facts();
        const operation = () => subject.create.execute({ ...createInput, isPrimary: true }, { authorization });
        if (status === UserStatus.Disable) {
          expect(await captureRejection(operation())).toMatchObject({
            httpStatus: 409,
            message: "用户已停用，不能新增任职或转岗",
          });
          expect(await facts()).toEqual(before);
          expect(subject.enqueueRebuildJobs).not.toHaveBeenCalled();
        } else {
          const result = await operation();
          expect(result).toEqual({ changed: true, result: { id: expect.any(Number) } });
          const after = await facts();
          expect(after.employments).toMatchObject([
            { id: result.result.id, status: EmploymentStatus.Enable, isPrimary: true, endTime: null },
          ]);
          expect(after.users).toEqual(before.users);
          expect(after.audits).toMatchObject([{ action: "admin.employment.create" }]);
          expect(after.dirty).toHaveLength(1);
          await seedDestination();
          const transferred = await subject.transfer.execute(transferInput(result.result.id, true), { authorization });
          const afterTransfer = await facts();
          expect(afterTransfer.users).toEqual(before.users);
          expect(afterTransfer.employments).toMatchObject([
            { id: result.result.id, status: EmploymentStatus.Disable, endTime: today, isPrimary: false },
            { id: transferred.result.id, status: EmploymentStatus.Enable, endTime: null, isPrimary: true },
          ]);
        }
      });
    }
    test(`Transfer ${scoped ? "HR" : "Full"} rejects a disabled User without changing any tenure, responsibility, audit or dirty fact`, async () => {
      const fixture = await seed();
      const id = fixture.employmentId;
      await seedAssignments(id, fixture.org.id);
      await getHarness().db.update(employments).set({ isPrimary: true }).where(eq(employments.id, id));
      await getHarness().db.update(users).set({ status: UserStatus.Disable }).where(eq(users.id, fixture.user.id));
      const otherPosition = await seedPosition(getHarness().db, { posCode: "OTHER", posName: "Other primary" });
      await seedDestination();
      await seedEmployment(getHarness().db, { ...fixture.value, posId: otherPosition.id, isPrimary: true });
      const authorization = await employmentAuthorization(fixture.org.id, scoped);
      const subject = commands();
      const before = await facts();
      expect(
        await captureRejection(subject.transfer.execute(transferInput(id, true), { authorization })),
      ).toMatchObject({ httpStatus: 409, message: "用户已停用，不能新增任职或转岗" });
      expect(await facts()).toEqual(before);
      expect(subject.enqueueRebuildJobs).not.toHaveBeenCalled();
    });
  }

  for (const scoped of [false, true]) {
    test(`${scoped ? "HR" : "Full"} still manages a disabled User's existing Open Employment and cannot reopen it`, async () => {
      const fixture = await seed();
      const id = fixture.employmentId;
      await seedAssignments(id, fixture.org.id);
      await getHarness().db.update(users).set({ status: UserStatus.Disable }).where(eq(users.id, fixture.user.id));
      const authorization = await employmentAuthorization(fixture.org.id, scoped);
      const subject = commands();
      const edit = await subject.update.execute(
        { employmentId: id, description: "Maintained while disabled" },
        { authorization },
      );
      expect(edit.changed).toBe(true);
      const pause = await subject.availability.execute({ employmentId: id, command: "pause" }, { authorization });
      expect(pause.changed).toBe(true);
      const set = await subject.primary.execute({ employmentId: id, command: "set" }, { authorization });
      expect(set.changed).toBe(true);
      const clear = await subject.primary.execute({ employmentId: id, command: "clear" }, { authorization });
      expect(clear.changed).toBe(true);
      const resume = await subject.availability.execute(
        { employmentId: id, command: "resume", expectedAncestorOrgCode: "ORG" },
        { authorization },
      );
      expect(resume.changed).toBe(true);
      const ended = await subject.end.execute({ employmentId: id }, { authorization });
      expect(ended.changed).toBe(true);
      const before = await facts();
      expect(before.users[0]!.status).toBe(UserStatus.Disable);
      expect(before.employments[0]).toMatchObject({
        description: "Maintained while disabled",
        status: EmploymentStatus.Disable,
        endTime: today,
        isPrimary: false,
      });
      expect(before.assignments.every((row) => row.status === AssignmentStatus.Disable)).toBe(true);
      expect(
        await captureRejection(
          subject.availability.execute(
            { employmentId: id, command: "resume", expectedAncestorOrgCode: "ORG" },
            { authorization },
          ),
        ),
      ).toBeInstanceOf(EmploymentNotEditableError);
      expect(await facts()).toEqual(before);
    });
  }

  test(`ends, transfers and resigns using the same Beijing date and retains original dates in audit`, async () => {
    const fixture = await seed();
    const original = fixture.employment;
    const secondPosition = await seedPosition(getHarness().db, { posCode: "SECOND", posName: "Second" });
    await seedDestination();
    const second = await seedEmployment(getHarness().db, {
      ...fixture.value,
      posId: secondPosition.id,
      isPrimary: true,
      startTime: today,
    });
    await getHarness()
      .db.update(employments)
      .set({ startTime: "2026-10-01", endTime: "2026-10-31" })
      .where(eq(employments.id, original.id));
    await seedAssignments(original.id, fixture.org.id);
    const subject = commands(undefined, { subjectIdentifier: fixture.user.subjectIdentifier });
    const app = await employmentApp(subject, fixture.user.id);
    async function expectPeriod(startTime: string | null, endTime: string | null, status: EmploymentStatus) {
      const response = await requestAdminQuery(app, "admin.employment.detail", { id: original.id });
      const detail = await readAdminResult(response);
      expect(response.status).toBe(200);
      const dates = { startTime, endTime, status };
      expect(detail).toMatchObject(dates);
    }
    await expectPeriod("2026-10-01", "2026-10-31", EmploymentStatus.Enable);
    const transferInput = { newOrgCode: "ORG", newPosCode: "DEST", isPrimary: true };
    const actions = [
      {
        procedure: "admin.employment.end",
        input: { id: original.id },
        result: null,
      },
      {
        procedure: "admin.employment.transfer",
        input: { id: second.id, data: transferInput },
        result: { id: expect.any(Number) },
      },
      { procedure: "admin.employment.resignUser", input: { username: "holder" }, result: null },
    ];
    for (const action of actions) {
      const response = await requestAdminMutation(app, action.procedure, action.input);
      const result = await readAdminResult(response);
      expect(response.status).toBe(200);
      const mutation = { changed: true, result: action.result };
      expect(result).toMatchObject(mutation);
      if (action !== actions[2]) {
        const [user] = await getHarness().db.select().from(users).where(eq(users.id, fixture.user.id));
        expect(user?.status).toBe(UserStatus.Enable);
        expect(subject.revokeUserSessions).not.toHaveBeenCalled();
      }
      if (action === actions[1]) {
        const [created] = await getHarness()
          .db.select()
          .from(employments)
          .where(eq(employments.status, EmploymentStatus.Enable));
        expect(created).toMatchObject({ startTime: today, endTime: null, isPrimary: true });
      }
    }
    await expectPeriod(null, today, EmploymentStatus.Disable);
    const after = await facts();
    expect(after.users[0]?.status).toBe(UserStatus.Disable);
    expect(subject.revokeUserSessions).toHaveBeenCalledTimes(1);
    expect(
      after.employments.map(({ status, isPrimary, startTime, endTime }) => ({ status, isPrimary, startTime, endTime })),
    ).toEqual(
      Array.from({ length: 3 }, () => ({
        status: EmploymentStatus.Disable,
        isPrimary: false,
        startTime: null,
        endTime: today,
      })),
    );
    const finalPeriod = { startTime: null, endTime: today };
    expect(after.audits.map(({ action, eventTime }) => ({ action, eventTime }))).toEqual(
      [
        "admin.organization_responsibility_assignment.end",
        "admin.organization_responsibility_assignment.end",
        "admin.employment.end",
        "admin.employment.transfer",
        "admin.employment.resign_user",
      ].map((action) => ({ action, eventTime: now })),
    );
    expect(after.audits.find((entry) => entry.action === "admin.employment.end")?.details).toMatchObject({
      previousPeriod: { startTime: "2026-10-01", endTime: "2026-10-31" },
      finalPeriod,
    });
    expect(after.audits.find((entry) => entry.action === "admin.employment.transfer")?.details).toMatchObject({
      previousPeriod: { startTime: today, endTime: null },
      finalPeriod,
    });
    expect(after.audits.find((entry) => entry.action === "admin.employment.resign_user")?.details).toMatchObject({
      endedEmployments: [{ previousPeriod: { startTime: today, endTime: null }, finalPeriod }],
    });
    expect(after.assignments.map(({ status, endTime }) => ({ status, endTime }))).toEqual([
      { status: AssignmentStatus.Disable, endTime: now },
      { status: AssignmentStatus.Disable, endTime: now },
    ]);
    await expectCompletedUserDocumentSources(getHarness().db, fixture.user.id, [
      "employment",
      "organization-responsibility-assignment",
      "user",
    ]);
  });

  test(`uses the current User status for stale create/transfer requests and returns a stable rejection`, async () => {
    const fixture = await seed();
    await seedAssignments(fixture.employmentId, fixture.org.id);
    await seedDestination();
    const subject = commands();
    const app = await employmentApp(subject, fixture.user.id);
    const visible = await requestAdminQuery(app, "admin.employment.detail", { id: fixture.employmentId });
    expect(await readAdminResult(visible)).toMatchObject({ allowedActions: { transfer: { allowed: true } } });
    await getHarness().db.update(users).set({ status: UserStatus.Disable }).where(eq(users.id, fixture.user.id));
    const before = await facts();
    for (const command of ["create", "transfer"] as const) {
      const body =
        command === "create"
          ? { ...createInput, posCode: "DEST", isPrimary: true }
          : { newOrgCode: "ORG", newPosCode: "DEST", isPrimary: true };
      const response = await requestAdminMutation(
        app,
        `admin.employment.${command}`,
        command === "create" ? body : { id: fixture.employmentId, data: body },
      );
      expect(response.status).toBe(409);
      expect(await readAdminError(response)).toMatchObject({ serviceCode: "EMPLOYMENT.USER_DISABLED" });
      expect(await facts()).toEqual(before);
    }
    const refreshed = await requestAdminQuery(app, "admin.employment.detail", { id: fixture.employmentId });
    expect(await readAdminResult(refreshed)).toMatchObject({
      allowedActions: {
        transfer: { allowed: false, reason: "USER_DISABLED" },
        pause: { allowed: true },
        end: { allowed: true },
        setPrimary: { allowed: true },
      },
    });
  });

  test("creates an enabled Employment with both dates unset when the Admin command clears the start date", async () => {
    const fixture = await seedVacancy();
    const app = await employmentApp(commands(), fixture.user.id);
    const response = await requestAdminMutation(app, "admin.employment.create", {
      username: "holder",
      orgCode: "ORG",
      posCode: "POS",
      startTime: null,
    });
    expect(response.status).toBe(200);
    const created = await facts();
    expect(created.employments).toMatchObject([{ status: EmploymentStatus.Enable, startTime: null, endTime: null }]);
  });

  test("Primary no-ops audit intent without rewriting Employment or registering dirty", async () => {
    const fixture = await seed();
    const subject = commands();
    const id = fixture.employmentId;
    const before = await facts();
    expect(await subject.primary.execute({ command: "clear", employmentId: id })).toEqual({
      changed: false,
      result: null,
    });
    const cleared = await facts();
    expect(cleared.employments).toEqual(before.employments);
    expect(cleared.dirty).toEqual([]);
    expect(cleared.audits).toMatchObject([{ details: { changed: false } }]);
    const set = await subject.primary.execute({ command: "set", employmentId: id });
    expect(set).toEqual({ changed: true, result: null });
    const established = await facts();
    expect(await subject.primary.execute({ command: "set", employmentId: id })).toEqual({
      changed: false,
      result: null,
    });
    const after = await facts();
    expect(after.employments).toEqual(established.employments);
    expect(after.dirty).toEqual(established.dirty);
    expect(after.audits.at(-1)!.details).toMatchObject({ changed: false });
    expect(subject.enqueueRebuildJobs).toHaveBeenCalledTimes(1);
  });

  for (const command of ["primary", "transfer"] as const) {
    test(`${command} waits for the lower Primary before locking its higher URL target`, async () => {
      const fixture = await seed();
      const lowId = fixture.employmentId;
      await getHarness().db.update(employments).set({ isPrimary: true }).where(eq(employments.id, lowId));
      const otherPosition = await seedPosition(getHarness().db, { posCode: "OTHER", posName: "Other" });
      const destination = await seedDestination();
      const higher = await seedEmployment(getHarness().db, { ...fixture.value, posId: otherPosition.id });
      const { locked, release, blocker } = holdEmploymentLock(lowId);
      await locked;
      const subject = commands();
      const pending =
        command === "primary"
          ? subject.primary.execute({ command: "set", employmentId: higher.id })
          : subject.transfer.execute(transferInput(higher.id, true));
      let opposite: Promise<unknown> | undefined;
      try {
        await waitForPostgresLock(getHarness().sql, "employment");
        // If the command locks its URL target first, this real NOWAIT fails.
        await getHarness().sql.begin(async (tx) => {
          await tx`select id from employment where id = ${higher.id} for update nowait`;
          await tx`select id from "user" where id = ${fixture.user.id} for update nowait`;
          await tx`select id from organization where id = ${fixture.org.id} for update nowait`;
          await tx`select id from position where id in (${otherPosition.id}, ${destination.id}) for update nowait`;
        });
        opposite = commands().primary.execute({ command: "clear", employmentId: lowId });
        await waitForPostgresLock(getHarness().sql, "employment", 2);
      } finally {
        release.resolve();
        await Promise.allSettled([blocker, pending, ...(opposite ? [opposite] : [])]);
      }
      const result = await pending;
      await opposite;
      expect(result.changed).toBe(true);
      const after = await facts();
      expect(after.employments.find((row) => row.id === lowId)!.isPrimary).toBe(false);
      expect(after.employments.filter((row) => row.isPrimary)).toHaveLength(1);
      expect(after.audits.filter((row) => row.targetType === "employment")).toHaveLength(2);
    });
  }

  test("Primary Create and Transfer share ascending locks for their existing multirow write sets", async () => {
    const fixture = await seed();
    const lowId = fixture.employmentId;
    await getHarness().db.update(employments).set({ isPrimary: true }).where(eq(employments.id, lowId));
    const higherPosition = await seedPosition(getHarness().db, { posCode: "HIGH", posName: "Higher existing Primary" });
    await seedPosition(getHarness().db, { posCode: "CREATE", posName: "Created position" });
    await seedPosition(getHarness().db, { posCode: "TRANSFER", posName: "Transferred position" });
    const higher = await seedEmployment(getHarness().db, {
      ...fixture.value,
      posId: higherPosition.id,
      isPrimary: true,
    });
    const { locked, release, blocker } = holdEmploymentLock(lowId);
    await locked;
    const subject = commands();
    const createPending = subject.create.execute({ ...createInput, posCode: "CREATE", isPrimary: true });
    let transferPending: ReturnType<typeof subject.transfer.execute> | undefined;
    try {
      await waitForPostgresLock(getHarness().sql, "employment");
      transferPending = subject.transfer.execute(transferInput(higher.id, true, "TRANSFER"));
      await waitForPostgresLock(getHarness().sql, "employment", 2);
      // Both commands selected the same two existing rows. Neither may prelock the higher row.
      await getHarness().sql.begin(async (tx) => {
        await tx`select id from employment where id = ${higher.id} for update nowait`;
        await tx`select id from "user" where id = ${fixture.user.id} for update nowait`;
        await tx`select id from organization where id = ${fixture.org.id} for update nowait`;
        await tx`select id from position where id = ${higherPosition.id} for update nowait`;
      });
    } finally {
      release.resolve();
      await Promise.allSettled([blocker, createPending, ...(transferPending ? [transferPending] : [])]);
    }
    const created = await createPending;
    const transferred = await transferPending;
    expect(created).toEqual({ changed: true, result: { id: expect.any(Number) } });
    expect(transferred).toEqual({ changed: true, result: { id: expect.any(Number) } });
    const after = await facts();
    expect(after.employments.find((row) => row.id === lowId)).toMatchObject({
      isPrimary: false,
      status: EmploymentStatus.Enable,
      endTime: null,
    });
    expect(after.employments.find((row) => row.id === higher.id)).toMatchObject({
      isPrimary: false,
      status: EmploymentStatus.Disable,
      endTime: today,
    });
    // Newly inserted rows were absent from both selected write sets; no phantom protection is claimed.
    for (const id of [created.result.id, transferred!.result.id]) {
      expect(after.employments.find((row) => row.id === id)).toMatchObject({
        isPrimary: true,
        status: EmploymentStatus.Enable,
        startTime: today,
        endTime: null,
      });
    }
    expect(after.employments).toHaveLength(4);
    expect(after.audits.map((row) => row.action).sort()).toEqual([
      "admin.employment.create",
      "admin.employment.transfer",
    ]);
    expect(after.audits.map((row) => row.details)).toMatchObject([{ changed: true }, { changed: true }]);
    await expectCompletedUserDocumentSources(getHarness().db, after.dirty[0]!.userId);
    expect(subject.enqueueRebuildJobs).toHaveBeenCalledTimes(2);
  });

  test.each([false, true])(
    "Primary Create uses the day after waiting for an existing Primary (expired: %s)",
    async (expired) => {
      const fixture = await seed();
      const id = fixture.employmentId;
      await getHarness().db.update(employments).set({ isPrimary: true }).where(eq(employments.id, id));
      await seedPosition(getHarness().db, { posCode: "NEW", posName: "New Position" });
      const before = await facts();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let instant = new Date("2026-09-07T15:59:59Z");
      const subject = commands(undefined, { clock: { nowDate: () => instant } });
      const app = await employmentApp(subject, fixture.user.id);
      const blocker = getHarness().sql.begin(async (tx) => {
        await tx`select id from employment where id = ${id} for update`;
        entered.resolve();
        await release.promise;
      });
      await Promise.race([entered.promise, blocker]);
      const pending = requestAdminMutation(app, "admin.employment.create", {
        username: "holder",
        orgCode: "ORG",
        posCode: "NEW",
        isPrimary: true,
        ...(expired ? { endTime: "2026-09-08" } : {}),
      });
      try {
        await waitForPostgresLock(getHarness().sql, "employment");
        instant = new Date("2026-09-07T16:00:00Z");
      } finally {
        release.resolve();
        await Promise.allSettled([blocker, pending]);
      }
      await blocker;
      const response = await pending;
      const after = await facts();
      if (expired) {
        expect(response.status).toBe(400);
        expect(after).toEqual(before);
      } else {
        expect(response.status).toBe(200);
        expect(after.employments).toMatchObject([
          { id, isPrimary: false },
          { isPrimary: true, status: EmploymentStatus.Enable, startTime: "2026-09-08" },
        ]);
        expect(after.audits).toMatchObject([{ action: "admin.employment.create", eventTime: instant }]);
      }
    },
  );

  test("Primary creation, set, and clear roll back Employment, audit and publication when audit fails", async () => {
    const fixture = await seed();
    await seedPosition(getHarness().db, { posCode: "NEW", posName: "New position" });
    const sentinel = new Error("primary audit failure");
    const subject = commands(undefined, {
      bindCreate(tx) {
        const participants = bindCreateEmploymentParticipants(tx);
        return { ...participants, auditLogWriter: failAudit(participants.auditLogWriter, sentinel) };
      },
      bindPrimary(tx) {
        const participants = bindManagePrimaryEmploymentParticipants(tx);
        return { ...participants, auditLogWriter: failAudit(participants.auditLogWriter, sentinel) };
      },
    });
    const before = await facts();
    const employmentId = fixture.employmentId;
    for (const command of [
      () => subject.primary.execute({ command: "set", employmentId }),
      () => subject.primary.execute({ command: "clear", employmentId }),
      () => subject.create.execute({ ...createInput, posCode: "NEW", isPrimary: true }),
    ]) {
      expect(await captureRejection(command())).toBe(sentinel);
      expect(await facts()).toEqual(before);
      expect(subject.enqueueRebuildJobs).not.toHaveBeenCalled();
    }
  });

  test("Transfer rolls back the old tenure, responsibilities, previous Primary, audit and publication at each failure site", async () => {
    const fixture = await seed();
    await seedAssignments(fixture.employmentId, fixture.org.id);
    const primaryPosition = await seedPosition(getHarness().db, { posCode: "PRIMARY", posName: "Primary" });
    const destination = await seedDestination();
    await seedEmployment(getHarness().db, { ...fixture.value, posId: primaryPosition.id, isPrimary: true });
    for (const stage of ["audit", "dirty", "unique"] as const) {
      const sentinel = new Error(`transfer ${stage}`);
      let contenderId: number | undefined;
      const subject = commands(undefined, {
        bindTransfer(tx) {
          const participants = bindTransferEmploymentParticipants(tx);
          if (stage === "audit") {
            return {
              ...participants,
              auditLogWriter: failAudit(participants.auditLogWriter, sentinel, "admin.employment.transfer"),
            };
          }
          if (stage !== "unique") return participants;
          return {
            ...participants,
            employmentStore: {
              ...participants.employmentStore,
              async createEmploymentRecord(input) {
                // The contender commits after the production duplicate precheck.
                const contender = await seedEmployment(getHarness().db, { ...fixture.value, posId: destination.id });
                contenderId = contender.id;
                return await participants.employmentStore.createEmploymentRecord(input);
              },
            },
          };
        },
        afterDocumentChange() {
          if (stage === "dirty") throw sentinel;
        },
      });
      const before = await facts();
      const error = await captureRejection(subject.transfer.execute(transferInput(fixture.employmentId, true)));
      if (stage === "unique") expect(error).toBeInstanceOf(EmploymentAlreadyExistsError);
      else expect(error).toBe(sentinel);
      const after = await facts();
      expect({ ...after, employments: after.employments.filter((row) => row.id !== contenderId) }).toEqual(before);
      expect(subject.enqueueRebuildJobs).not.toHaveBeenCalled();
    }
  });

  test("Transfer retains already ended responsibility time and cannot rewrite the old tenure on retry", async () => {
    const fixture = await seed();
    const children = await seedAssignments(fixture.employmentId, fixture.org.id);
    const historicalEnd = new Date("2026-07-01T00:00:00Z");
    await getHarness()
      .db.update(assignments)
      .set({ status: AssignmentStatus.Disable, endTime: historicalEnd })
      .where(eq(assignments.id, children[0]!.id));
    await seedDestination();
    const subject = commands();
    const input = transferInput(fixture.employmentId, true);
    const result = await subject.transfer.execute(input);
    expect(result).toEqual({ changed: true, result: { id: expect.any(Number) } });
    const after = await facts();
    expect(after.employments.find((row) => row.id === input.employmentId)).toMatchObject({
      status: EmploymentStatus.Disable,
      isPrimary: false,
      endTime: today,
    });
    expect(after.employments.find((row) => row.id === result.result.id)).toMatchObject({
      status: EmploymentStatus.Enable,
      isPrimary: true,
      startTime: today,
      endTime: null,
    });
    expect(after.assignments.map((row) => row.endTime)).toEqual([historicalEnd, now]);
    expect(after.audits).toHaveLength(2);
    await expectCompletedUserDocumentSources(getHarness().db, after.dirty[0]!.userId);
    expect(await captureRejection(subject.transfer.execute(input))).toBeInstanceOf(EmploymentNotEditableError);
    expect(await facts()).toEqual(after);
  });

  for (const secondCommand of ["pause", "profile", "end"] as const) {
    test(`a competing ${secondCommand} observes the committed Employment state`, async () => {
      const fixture = await seed();
      const id = fixture.employmentId;
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const first = commands(undefined, {
        bindAvailability: beforeAudit(bindChangeEmploymentAvailabilityParticipants, async () => {
          entered.resolve();
          await release.promise;
        }),
      });
      const firstPending = first.availability.execute({ employmentId: id, command: "pause" });
      await Promise.race([entered.promise, firstPending]);
      const second = commands();
      const secondPending =
        secondCommand === "profile"
          ? second.update.execute({ employmentId: id, description: "Saved" })
          : secondCommand === "end"
            ? second.end.execute({ employmentId: id })
            : second.availability.execute({ employmentId: id, command: "pause" });
      try {
        await waitForPostgresLock(getHarness().sql, "employment");
        await getHarness().sql.begin(async (tx) => {
          await tx`select id from "user" where id = ${fixture.user.id} for update nowait`;
          await tx`select id from organization where id = ${fixture.org.id} for update nowait`;
          await tx`select id from position where id = ${fixture.position.id} for update nowait`;
        });
      } finally {
        release.resolve();
        await Promise.allSettled([firstPending, secondPending]);
      }
      expect(await firstPending).toEqual({ changed: true, result: null });
      expect(await secondPending).toEqual({ changed: secondCommand !== "pause", result: null });
      const after = await facts();
      expect(after.employments[0]).toMatchObject({
        status: secondCommand === "end" ? EmploymentStatus.Disable : EmploymentStatus.Pause,
        description: secondCommand === "profile" ? "Saved" : null,
      });
      expect(after.audits).toHaveLength(2);
      expect(after.audits[1]!.details).toMatchObject({ changed: secondCommand !== "pause" });
      await expectCompletedUserDocumentSources(getHarness().db, after.dirty[0]!.userId);
    });
  }

  test("description no-op is silent; lifecycle no-ops audit intent without rewriting time or dirty", async () => {
    const fixture = await seed();
    const id = fixture.employmentId;
    const subject = commands();
    const initial = await facts();
    expect(await captureRejection(subject.update.execute({ employmentId: id }))).toBeInstanceOf(BadRequestError);
    expect(await subject.update.execute({ employmentId: id, description: null })).toEqual({
      changed: false,
      result: null,
    });
    expect(await facts()).toEqual(initial);
    const resume = await subject.availability.execute({
      employmentId: id,
      command: "resume",
      expectedAncestorOrgCode: "ORG",
    });
    expect(resume).toEqual({ changed: false, result: null });
    const resumed = await facts();
    expect(resumed.dirty).toEqual([]);
    expect(resumed.audits).toMatchObject([{ details: { changed: false } }]);
    await subject.end.execute({ employmentId: id });
    const ended = await facts();
    expect(await subject.end.execute({ employmentId: id })).toEqual({ changed: false, result: null });
    const after = await facts();
    expect(after.employments).toEqual(ended.employments);
    expect(after.employments[0]!.endTime).toEqual(today);
    expect(after.dirty).toEqual(ended.dirty);
    expect(after.audits.at(-1)!.details).toMatchObject({ changed: false });
    for (const command of ["resume", "pause"] as const) {
      expect(
        await captureRejection(
          subject.availability.execute({ employmentId: id, command, expectedAncestorOrgCode: "ORG" }),
        ),
      ).toBeInstanceOf(EmploymentNotEditableError);
    }
    expect(await facts()).toEqual(after);
  });

  test("ending Employment rolls back selected responsibilities, audit and publication at each failure site", async () => {
    const fixture = await seed();
    await seedAssignments(fixture.employmentId, fixture.org.id);
    for (const stage of ["cascade", "audit", "dirty"] as const) {
      const sentinel = new Error(`injected ${stage}`);
      const subject = commands(undefined, {
        bindEnd(tx) {
          const participants = bindEndEmploymentParticipants(tx);
          if (stage === "cascade") {
            return {
              ...participants,
              responsibilityParentLifecycle: {
                ...participants.responsibilityParentLifecycle,
                endOpenAssignmentsForEmployment: failAfter(
                  participants.responsibilityParentLifecycle.endOpenAssignmentsForEmployment,
                  sentinel,
                ),
              },
            };
          }
          if (stage === "audit") {
            return {
              ...participants,
              auditLogWriter: {
                recordAuditLog: failAfter(participants.auditLogWriter.recordAuditLog, sentinel),
              },
            };
          }
          return participants;
        },
        afterDocumentChange() {
          if (stage === "dirty") throw sentinel;
        },
      });
      const before = await facts();
      expect(await captureRejection(subject.end.execute({ employmentId: fixture.employmentId }))).toBe(sentinel);
      expect(await facts()).toEqual(before);
      expect(subject.enqueueRebuildJobs).not.toHaveBeenCalled();
    }
  });

  for (const parentCommand of ["end", "transfer", "resign"] as const) {
    test(`${parentCommand} locks Employment then children in ID order before any parent write and rechecks a direct End winner`, async () => {
      const fixture = await seed();
      const children = await seedAssignments(fixture.employmentId, fixture.org.id);
      let secondEmploymentId: number | undefined;
      if (parentCommand === "resign") {
        const position = await seedPosition(getHarness().db, { posCode: "SECOND", posName: "Second" });
        const second = await seedEmployment(getHarness().db, { ...fixture.value, posId: position.id });
        secondEmploymentId = second.id;
        await getHarness()
          .db.update(assignments)
          .set({ employmentId: secondEmploymentId })
          .where(eq(assignments.id, children[1]!.id));
      }
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const direct = commands(undefined, {
        bindAssignment: beforeAudit(bindManageOrganizationResponsibilityAssignmentLifecycleParticipants, async () => {
          entered.resolve();
          await release.promise;
        }),
      });
      const directPending = direct.assignment.execute({ command: "end", id: children[1]!.id });
      await Promise.race([entered.promise, directPending]);
      let parentWriteEntered = false;
      const parent = commands(
        (tx) => ({
          ...tx,
          repositories: {
            ...tx.repositories,
            employment: {
              ...tx.repositories.employment,
              updateEmploymentRecord: async (...args) => {
                parentWriteEntered = true;
                return await tx.repositories.employment.updateEmploymentRecord(...args);
              },
            },
          },
        }),
        {
          bindTransfer(tx) {
            const participants = bindTransferEmploymentParticipants(tx);
            return {
              ...participants,
              employmentStore: {
                ...participants.employmentStore,
                async updateEmploymentRecord(...args) {
                  parentWriteEntered = true;
                  return await participants.employmentStore.updateEmploymentRecord(...args);
                },
              },
            };
          },
          bindEnd(tx) {
            const participants = bindEndEmploymentParticipants(tx);
            return {
              ...participants,
              employmentStore: {
                ...participants.employmentStore,
                async updateEmploymentRecord(...args) {
                  parentWriteEntered = true;
                  return await participants.employmentStore.updateEmploymentRecord(...args);
                },
              },
            };
          },
        },
      );
      await seedDestination();
      const parentPending =
        parentCommand === "resign"
          ? parent.resign.execute({ username: "holder" })
          : parentCommand === "end"
            ? parent.end.execute({ employmentId: fixture.employmentId })
            : parent.transfer.execute(transferInput(fixture.employmentId, false));
      try {
        await waitForPostgresLock(getHarness().sql, "organization_responsibility_assignment");
        for (const query of [
          () =>
            getHarness().sql.begin(async (tx) => {
              await tx`select id from employment where id = ${fixture.employmentId} for update nowait`;
            }),
          () =>
            getHarness().sql.begin(async (tx) => {
              await tx`select id from organization_responsibility_assignment where id = ${children[0]!.id} for update nowait`;
            }),
        ]) {
          const blocked = await captureRejection(query());
          expect(extractPostgresError(blocked)?.code).toBe("55P03");
        }
        if (secondEmploymentId !== undefined) {
          const blocked = await captureRejection(
            getHarness().sql.begin(async (tx) => {
              await tx`select id from employment where id = ${secondEmploymentId} for update nowait`;
            }),
          );
          expect(extractPostgresError(blocked)?.code).toBe("55P03");
        }
        expect(parentWriteEntered).toBe(false);
        const visible = await facts();
        expect(visible.employments[0]!.status).toBe(EmploymentStatus.Enable);
        expect(visible.assignments.map((row) => row.status)).toEqual([
          AssignmentStatus.Enable,
          AssignmentStatus.Enable,
        ]);
      } finally {
        release.resolve();
        await Promise.allSettled([directPending, parentPending]);
      }
      await directPending;
      const result = await parentPending;
      expect(result).toEqual({
        changed: true,
        result: parentCommand === "transfer" ? { id: expect.any(Number) } : null,
      });
      const after = await facts();
      expect(after.assignments.map((row) => ({ status: row.status, endTime: row.endTime }))).toEqual([
        { status: AssignmentStatus.Disable, endTime: now },
        { status: AssignmentStatus.Disable, endTime: now },
      ]);
      expect(
        after.audits
          .filter((row) => row.targetType === "organization_responsibility_assignment")
          .map((row) => row.targetId)
          .sort(),
      ).toEqual(children.map((row) => row.id));
      expect(after.audits).toHaveLength(3);
      const parentAction =
        parentCommand === "resign" ? "admin.employment.resign_user" : `admin.employment.${parentCommand}`;
      expect(after.audits.find(({ action }) => action === parentAction)?.eventTime).toEqual(now);
      expect(
        after.audits.find(
          ({ targetType, targetId }) =>
            targetType === "organization_responsibility_assignment" && targetId === children[0]!.id,
        )?.eventTime,
      ).toEqual(now);
      await expectCompletedUserDocumentSources(getHarness().db, after.dirty[0]!.userId);
    });
  }

  for (const scoped of [false, true]) {
    test(`Resignation ${scoped ? "HR" : "Full"} retry audits no-op and retries best-effort Sessions without rewriting facts`, async () => {
      const fixture = await seed();
      await seedAssignments(fixture.employmentId, fixture.org.id);
      const authorization = scoped
        ? await createTestAdminPolicy(getHarness().db).getUserAuthorization(
            await seedHrActor(getHarness().db, [fixture.org.id]),
          )
        : undefined;
      const subject = commands(undefined, {
        revocationError: new Error("session failure"),
        subjectIdentifier: fixture.user.subjectIdentifier,
      });
      expect(await subject.resign.execute({ username: "holder" }, { authorization })).toEqual({
        changed: true,
        result: null,
      });
      const committed = await facts();
      expect(committed.users[0]!.status).toBe(UserStatus.Disable);
      expect(committed.employments[0]).toMatchObject({
        status: EmploymentStatus.Disable,
        endTime: today,
        isPrimary: false,
      });
      const enqueuedBeforeRetry = subject.enqueueRebuildJobs.mock.calls.length;
      expect(await subject.resign.execute({ username: "holder" }, { authorization })).toEqual({
        changed: false,
        result: null,
      });
      const repeated = await facts();
      expect({ ...repeated, audits: committed.audits }).toEqual(committed);
      expect(repeated.audits.at(-1)).toMatchObject({
        action: "admin.employment.resign_user",
        details: { changed: false },
      });
      expect(subject.revokeUserSessions).toHaveBeenCalledTimes(2);
      expect(subject.enqueueRebuildJobs).toHaveBeenCalledTimes(enqueuedBeforeRetry);
    });
  }

  test("Resignation rolls back User, tenures, responsibilities, audit and publication at each failure site", async () => {
    const fixture = await seed();
    await seedAssignments(fixture.employmentId, fixture.org.id);
    for (const stage of ["audit", "dirty"] as const) {
      const sentinel = new Error(stage);
      const subject = commands((tx) =>
        stage === "audit"
          ? auditFailure(tx, sentinel, "admin.employment.resign_user")
          : invalidationFailure(tx, sentinel),
      );
      const before = await facts();
      expect(await captureRejection(subject.resign.execute({ username: "holder" }))).toBe(sentinel);
      expect(await facts()).toEqual(before);
      expect(subject.revokeUserSessions).not.toHaveBeenCalled();
      expect(subject.enqueueRebuildJobs).not.toHaveBeenCalled();
    }
  });

  test("Resignation reports a required afterCommit failure as committed while retaining the business result", async () => {
    await seed();
    const subject = commands((tx) => {
      tx.afterCommit.required("resignation-required", () => {
        throw new Error("required failure");
      });
      return tx;
    });
    expect(await captureRejection(subject.resign.execute({ username: "holder" }))).toBeInstanceOf(
      AdminMutationCommittedError,
    );
    const after = await facts();
    expect(after.users[0]!.status).toBe(UserStatus.Disable);
    expect(after.employments[0]!.endTime).toEqual(today);
    expect(after.audits).toMatchObject([{ action: "admin.employment.resign_user", details: { changed: true } }]);
    await expectCompletedUserDocumentSources(getHarness().db, after.dirty[0]!.userId);
  });

  test("Resignation reports confirmed lifecycle failure after committing", async () => {
    await seed();
    const subject = commands(undefined, { prepareRepairError: new Error("prepare repair failed") });
    expect(await captureRejection(subject.resign.execute({ username: "holder" }))).toBeInstanceOf(
      AdminMutationCommittedError,
    );
    const after = await facts();
    expect(after.users[0]!.status).toBe(UserStatus.Disable);
    expect(after.audits).toMatchObject([{ action: "admin.employment.resign_user", details: { changed: true } }]);
    await expectCompletedUserDocumentSources(getHarness().db, after.dirty[0]!.userId);
  });

  test("Resignation waits for User lock before locking its durable transition intent or Employments", async () => {
    const fixture = await seed();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const blocker = getHarness().sql.begin(async (tx) => {
      await tx`select id from "user" where id = ${fixture.user.id} for update`;
      entered.resolve();
      await release.promise;
    });
    await Promise.race([entered.promise, blocker]);
    const subject = commands();
    const pending = subject.resign.execute({ username: "holder" });
    try {
      await waitForPostgresLock(getHarness().sql, '"user"');
      await getHarness().sql.begin(async (tx) => {
        await tx`select id from employment where id = ${fixture.employmentId} for update nowait`;
      });
      const intents = await getHarness().db.select().from(subjectAccessTransitions);
      expect(intents).toMatchObject([{ status: "pending" }]);
      await getHarness().sql.begin(async (tx) => {
        await tx`select id from subject_access_transition where id = ${intents[0]!.id} for update nowait`;
      });
    } finally {
      release.resolve();
      await Promise.allSettled([blocker, pending]);
    }
    const result = await pending;
    expect(result).toEqual({ changed: true, result: null });
  });

  test("Resignation locks User then all Employments in ascending order before writing", async () => {
    const fixture = await seed();
    const position = await seedPosition(getHarness().db, { posCode: "SECOND", posName: "Second" });
    const higher = await seedEmployment(getHarness().db, {
      ...fixture.value,
      posId: position.id,
      status: EmploymentStatus.Pause,
    });
    const { locked, release, blocker } = holdEmploymentLock(fixture.employmentId);
    await locked;
    const subject = commands();
    const pending = subject.resign.execute({ username: "holder" });
    try {
      await waitForPostgresLock(getHarness().sql, "employment");
      const userBlocked = await captureRejection(
        getHarness().sql.begin(async (tx) => {
          await tx`select id from "user" where id = ${fixture.user.id} for update nowait`;
        }),
      );
      expect(extractPostgresError(userBlocked)?.code).toBe("55P03");
      await getHarness().sql.begin(async (tx) => {
        await tx`select id from employment where id = ${higher.id} for update nowait`;
      });
      const visible = await facts();
      expect(visible.users[0]!.status).toBe(UserStatus.Enable);
      expect(visible.employments.map((row) => row.endTime)).toEqual([null, null]);
    } finally {
      release.resolve();
      await Promise.allSettled([blocker, pending]);
    }
    const result = await pending;
    expect(result).toEqual({ changed: true, result: null });
    const after = await facts();
    expect(after.employments.map((row) => ({ status: row.status, endTime: row.endTime }))).toEqual([
      { status: EmploymentStatus.Disable, endTime: today },
      { status: EmploymentStatus.Disable, endTime: today },
    ]);
  });

  test("real concurrent create conflict passes both prechecks and maps wrapped unique violation", async () => {
    const fixture = await seedVacancy();
    let arrived = 0;
    const gate = Promise.withResolvers<void>();
    const subject = commands(undefined, {
      bindCreate(tx) {
        const participants = bindCreateEmploymentParticipants(tx);
        return {
          ...participants,
          employmentStore: {
            ...participants.employmentStore,
            async getOpenEmploymentByUserOrgPosId(...args) {
              const found = await participants.employmentStore.getOpenEmploymentByUserOrgPosId(...args);
              if (++arrived === 2) gate.resolve();
              await gate.promise;
              return found;
            },
          },
        };
      },
    });
    const input = { username: "holder", orgCode: "ORG", posCode: "POS", startTime: "2026-09-08" };
    const results = await Promise.allSettled([subject.create.execute(input), subject.create.execute(input)]);
    expect(results.filter((row) => row.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((row) => row.status === "rejected");
    expect(rejected?.reason).toBeInstanceOf(EmploymentAlreadyExistsError);
    const after = await facts();
    expect(after.employments).toMatchObject([{ status: EmploymentStatus.Pending }]);
    expect(after.audits).toMatchObject([{ details: { changed: true } }]);
    await expectCompletedUserDocumentSources(getHarness().db, after.dirty[0]!.userId);
    const raw = await captureRejection(getHarness().db.insert(employments).values(fixture.value));
    expect(raw).toHaveProperty("cause");
    expect(extractPostgresError(raw)).toEqual({
      code: "23505",
      constraint: "employment_active_relationship_unique_idx",
    });
  });
});
