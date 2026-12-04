import { describe, expect, mock, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AdminOrganizationResponsibilityAuthorization } from "@backend/directory/authorization/admin";
import { OrganizationHasOpenResponsibilityAssignmentError } from "@backend/directory/domain/organization";
import {
  OrganizationResponsibilityAssignmentCardinalityConflictError,
  OrganizationResponsibilityAssignmentDuplicateOpenError,
  OrganizationResponsibilityAssignmentNotFoundError,
  OrganizationResponsibilityAssignmentUnmanageableConflictError,
} from "@backend/directory/domain/organization-responsibility";
import {
  bindChangeEmploymentAvailabilityParticipants,
  createChangeEmploymentAvailabilityUseCase,
} from "@backend/directory/employment/admin-commands";
import {
  bindCreateOrganizationResponsibilityAssignmentParticipants,
  bindManageOrganizationResponsibilityAssignmentLifecycleParticipants,
  createCreateOrganizationResponsibilityAssignmentUseCase,
  createManageOrganizationResponsibilityAssignmentLifecycleUseCase,
} from "@backend/directory/organization-responsibility/admin-commands";
import { createOrganizationResponsibilityService } from "@backend/directory/organization-responsibility/admin-queries";
import { OrganizationResponsibilityAssignmentViewSchema } from "@backend/directory/organization-responsibility/admin-schema";
import { createSubjectAccessBarrier } from "@backend/identity/subject-access";
import { createSubjectAccessLifecycle } from "@backend/identity/subject-access/lifecycle";
import { createInMemorySubjectAccessStore } from "@backend/identity/subject-access/testing";
import type { DbClient } from "@backend/platform/db";
import {
  auditLogs,
  employments,
  organizationClosures,
  organizationResponsibilityAssignments,
  organizations,
  positions,
  subjectAccessTransitions,
  UserDocumentRebuildReason,
  userDocumentRebuildStates,
  users,
} from "@backend/platform/db/schema/public";
import { createSubjectAccessTransitionRepository } from "@backend/platform/db/subject-access-transition";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import {
  seedEmployment,
  seedOrganization,
  seedOrgTree,
  seedPosition,
  seedRoleAssignment,
  seedUser,
} from "@backend/platform/db/testing/seed";
import { mapUnitOfWork, type TransactionContext, type UnitOfWorkPort } from "@backend/platform/unit-of-work";
import { createAdminApiRepositories } from "@backend/surfaces/admin/composition/repositories";
import type { AdminApiTxPorts } from "@backend/surfaces/admin/composition/tx";
import { createAdminApiUseCases } from "@backend/surfaces/admin/composition/use-cases";
import { createOrganizationService } from "@backend/surfaces/admin/services/organization/organization.service";
import { createPositionService } from "@backend/surfaces/admin/services/position/position.service";
import { createUserService } from "@backend/surfaces/admin/services/user/user.service";
import {
  testFullOrganizationResponsibilityAuthorization,
  withTestFullOrganizationResponsibilityAuthorization,
} from "@backend/surfaces/admin/testing/admin-authorization";
import {
  OrganizationResponsibilityAssignmentStatus as AssignmentStatus,
  OrganizationResponsibilityTypeCode as AssignmentType,
  EmploymentStatus,
  OrganizationStatus,
  PositionStatus,
  RoleAssignmentTargetType,
  UserStatus,
  UserType,
} from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { and, eq, inArray, type SQL } from "drizzle-orm";
import {
  createDocumentCommandUnitOfWork,
  createTestAdminPolicy,
  createTestSourceCommandDependencies,
  failAfter,
  grantAdminRole,
  runInRollback,
  seedHrActor,
} from "../support/admin-harness";
import { waitForPostgresLock } from "../support/postgres-lock";
import {
  type createUserDocumentSourceConsumer,
  expectCompletedUserDocumentSources,
} from "../support/user-document-workflow";

const getHarness = useDrizzlePostgresTestHarness();

function assignmentInput(employmentId: number, typeCode: AssignmentType, targetOrganizationCode = "TARGET") {
  return { employmentId, typeCode, targetOrganizationCode };
}

function assignmentRows() {
  return getHarness().db.select().from(organizationResponsibilityAssignments);
}

function auditRows() {
  return getHarness().db.select().from(auditLogs);
}

function dirtyRows() {
  return getHarness().db.select().from(userDocumentRebuildStates);
}

function transitionRows() {
  return getHarness().db.select().from(subjectAccessTransitions);
}

function auditActions() {
  return getHarness().db.select({ action: auditLogs.action }).from(auditLogs);
}

function organizationStatuses(id?: number) {
  const { status } = organizations;
  return getHarness()
    .db.select({ status })
    .from(organizations)
    .where(id === undefined ? undefined : eq(organizations.id, id));
}

function userStatuses(id?: number) {
  const { status } = users;
  return getHarness()
    .db.select({ status })
    .from(users)
    .where(id === undefined ? undefined : eq(users.id, id));
}

function auditDetailsOnly() {
  const { details } = auditLogs;
  return getHarness().db.select({ details }).from(auditLogs);
}

function assignmentEndFacts(id?: number) {
  const { endTime, status } = organizationResponsibilityAssignments;
  return getHarness()
    .db.select({ endTime, status })
    .from(organizationResponsibilityAssignments)
    .where(id === undefined ? undefined : eq(organizationResponsibilityAssignments.id, id));
}

function auditDetails() {
  const { action, details } = auditLogs;
  return getHarness().db.select({ action, details }).from(auditLogs);
}

function employmentStatuses(where: SQL) {
  const { status } = employments;
  return getHarness().db.select({ status }).from(employments).where(where);
}

function assignmentStatuses(id?: number) {
  const { status } = organizationResponsibilityAssignments;
  return getHarness()
    .db.select({ status })
    .from(organizationResponsibilityAssignments)
    .where(id === undefined ? undefined : eq(organizationResponsibilityAssignments.id, id));
}
async function assignmentFacts() {
  return { assignments: await assignmentRows(), audits: await auditRows(), dirty: await dirtyRows() };
}

async function clearAssignmentEffects(producer: ReturnType<typeof mockRebuildQueue>) {
  await getHarness().db.delete(auditLogs);
  await getHarness().db.delete(userDocumentRebuildStates);
  producer.mockClear();
}

function assignmentSeed(
  fixture: AssignmentScenario,
  typeCode: AssignmentType,
  values: Partial<
    Pick<
      typeof organizationResponsibilityAssignments.$inferInsert,
      "employmentId" | "targetOrganizationId" | "status" | "endTime"
    >
  > = {},
) {
  return {
    employmentId: fixture.employmentId,
    targetOrganizationId: fixture.targetOrganizationId,
    typeCode,
    status: AssignmentStatus.Enable,
    startTime: fixture.now,
    ...values,
  };
}

describe("Organization Responsibility Assignment PostgreSQL command", () => {
  test("commits Assignment, create audit, Profile Dirty, and then wakes the rebuild queue", async () => {
    const fixture = await seedScenario();
    const enqueueRebuildJobs = mockRebuildQueue();
    const useCase = createUseCase(fixture.now, enqueueRebuildJobs);

    const result = await useCase.execute(assignmentInput(fixture.employmentId, AssignmentType.Head), {
      auditContext: { actorType: "admin", actorUserId: fixture.userId, sourceApp: "iam-admin" },
    });
    expect(result).toEqual({ changed: true, result: { id: 1 } });

    expect(await assignmentRows()).toEqual([
      expect.objectContaining({
        id: 1,
        employmentId: fixture.employmentId,
        targetOrganizationId: fixture.targetOrganizationId,
        typeCode: AssignmentType.Head,
        status: AssignmentStatus.Enable,
        startTime: fixture.now,
        endTime: null,
      }),
    ]);
    expect(await auditRows()).toEqual([
      expect.objectContaining({
        action: "admin.organization_responsibility_assignment.create",
        targetType: "organization_responsibility_assignment",
        targetId: 1,
      }),
    ]);
    expect(await dirtyRows()).toEqual([
      expect.objectContaining({
        userId: fixture.userId,
        reasonCodes: [UserDocumentRebuildReason.OrganizationResponsibilityAssignmentUpdated],
      }),
    ]);
    expect(enqueueRebuildJobs).toHaveBeenCalledWith([expect.objectContaining({ userId: fixture.userId })]);

    const service = assignmentReads();
    const page = await service.listAssignments({ orgCode: "TARGET" });
    expect(page.nextCursor).toBeNull();
    expect(page.items).toEqual([
      expect.objectContaining({
        id: 1,
        holder: expect.objectContaining({
          employmentId: fixture.employmentId,
          organization: expect.objectContaining({
            fullPath: [
              expect.objectContaining({ orgCode: "HOLDER_ROOT" }),
              expect.objectContaining({ orgCode: "HOLDER" }),
            ],
          }),
        }),
        targetOrganization: expect.objectContaining({
          fullPath: [expect.objectContaining({ orgCode: "TARGET" })],
        }),
      }),
    ]);
    expect(await service.detailAssignment({ orgCode: "TARGET", id: 1 })).toEqual(page.items[0]!);
  });

  test("lets scoped HR create cross-root self-holder Assignments while concealing every out-of-scope endpoint combination", async () => {
    const fixture = await seedScenario();
    const outside = await seedOutsideEmployment();
    const enqueueRebuildJobs = mockRebuildQueue();
    const rawUseCase = createRawUseCase(fixture.now, enqueueRebuildJobs);
    const db = getHarness().db;
    await grantAdminRole(db, fixture.userId, fixture.targetOrganizationId, "iam:hr-admin");
    const role = await db.query.roles.findFirst({ where: { roleCode: "iam:hr-admin" } });
    if (!role) throw new Error("Missing HR role");
    await seedRoleAssignment(db, {
      roleId: role.id,
      targetType: RoleAssignmentTargetType.Employment,
      targetId: fixture.employmentId,
    });
    const policy = createTestAdminPolicy(db);
    const authorization = await policy.getOrganizationResponsibilityAuthorization({
      userId: fixture.userId,
      username: "holder",
      roles: ["iam:hr-admin"],
    });
    const options = {
      authorization,
      auditContext: {
        actorType: "admin" as const,
        actorUserId: fixture.userId,
        sourceApp: "iam-admin" as const,
      },
    };

    const head = await rawUseCase.execute(assignmentInput(fixture.employmentId, AssignmentType.Head), options);
    const supervising = await rawUseCase.execute(
      assignmentInput(fixture.employmentId, AssignmentType.Supervising),
      options,
    );
    expect(head.result.id).toBeGreaterThan(0);
    expect(supervising.result.id).toBeGreaterThan(head.result.id);

    for (const input of [
      { employmentId: fixture.employmentId, targetOrganizationCode: outside.organizationCode },
      { employmentId: outside.employmentId, targetOrganizationCode: "TARGET" },
      { employmentId: outside.employmentId, targetOrganizationCode: outside.organizationCode },
    ]) {
      expect(
        await captureRejection(
          rawUseCase.execute(
            {
              ...input,
              typeCode: AssignmentType.Supervising,
            },
            options,
          ),
        ),
      ).toBeInstanceOf(OrganizationResponsibilityAssignmentNotFoundError);
    }

    const assignmentRecords = await assignmentRows();
    const auditRecords = await auditRows();
    const dirtyRecords = await dirtyRows();
    expect(assignmentRecords).toHaveLength(2);
    expect(assignmentRecords.map((row) => row.typeCode).sort()).toEqual([
      AssignmentType.Head,
      AssignmentType.Supervising,
    ]);
    expect(auditRecords).toHaveLength(2);
    expect(dirtyRecords).toHaveLength(1);
    expect(dirtyRecords[0]).toMatchObject({ userId: fixture.userId });
  });

  test("returns opaque scoped blockers for a full-admin Assignment with an invisible holder", async () => {
    const fixture = await seedScenario();
    const outside = await seedOutsideEmployment();
    const enqueueRebuildJobs = mockRebuildQueue();
    const fullCreate = createUseCase(fixture.now, enqueueRebuildJobs);
    const hidden = await fullCreate.execute(assignmentInput(outside.employmentId, AssignmentType.Head));
    const before = await assignmentFacts();
    const db = getHarness().db;
    const actor = await seedHrActor(db, [fixture.holderOrganizationId, fixture.targetOrganizationId]);
    const policy = createTestAdminPolicy(db);
    const responsibilityAuthorization = await policy.getOrganizationResponsibilityAuthorization(actor);
    const scopedCreate = createRawUseCase(fixture.now, enqueueRebuildJobs);
    const createFailure = await captureRejection(
      scopedCreate.execute(assignmentInput(fixture.employmentId, AssignmentType.Head), {
        authorization: responsibilityAuthorization,
      }),
    );
    expect(createFailure).toBeInstanceOf(OrganizationResponsibilityAssignmentUnmanageableConflictError);
    expect((createFailure as Error).message).toBe("责任槽位已占用；如果当前列表没有可管理记录，请联系完整管理员");
    expect(JSON.stringify(createFailure)).not.toContain(String(hidden.result.id));
    expect(JSON.stringify(createFailure)).not.toContain(String(outside.employmentId));

    expect(await assignmentFacts()).toEqual(before);

    const unitOfWork = createUnitOfWork(fixture.now, enqueueRebuildJobs);
    const organizationService = createOrganizationCommand(unitOfWork);
    const organizationAuthorization = await policy.getOrganizationAuthorization(actor);
    const detail = await organizationService.getOrganizationDetailByCodeForAdmin("TARGET", organizationAuthorization);
    const allowedActions = organizationAuthorization.getAllowedActions(detail.authorizationFacts);
    expect(allowedActions).toMatchObject({
      changeStatus: { allowed: false, reason: "UNMANAGEABLE_RESPONSIBILITY_BLOCKED" },
      delete: { allowed: false, reason: "UNMANAGEABLE_RESPONSIBILITY_BLOCKED" },
    });
    expect(JSON.stringify(allowedActions)).not.toContain(String(hidden.result.id));
    expect(JSON.stringify(allowedActions)).not.toContain(String(outside.employmentId));
  });

  test("rolls back Assignment, audit, and Dirty together and suppresses wake-up", async () => {
    const fixture = await seedScenario();
    const enqueueRebuildJobs = mockRebuildQueue();
    const unitOfWork = createUnitOfWork(fixture.now, enqueueRebuildJobs);
    const sentinel = new Error("force rollback after all pre-commit writes");
    const command = withTestFullOrganizationResponsibilityAuthorization(
      createCreateOrganizationResponsibilityAssignmentUseCase({
        ...unitOfWork.source,
        recordUserDocumentChanges: failAfter(unitOfWork.source.recordUserDocumentChanges, sentinel),
      }),
    );
    expect(await captureRejection(command.execute(assignmentInput(fixture.employmentId, AssignmentType.Head)))).toBe(
      sentinel,
    );
    expect(await assignmentRows()).toEqual([]);
    expect(await auditRows()).toEqual([]);
    expect(await dirtyRows()).toEqual([]);
    expect(enqueueRebuildJobs).not.toHaveBeenCalled();
  });

  test("keeps the committed fact when the best-effort wake-up fails", async () => {
    const fixture = await seedScenario();
    const wakeFailure = new Error("queue unavailable");
    const enqueueRebuildJobs = mock(async () => {
      throw wakeFailure;
    });
    const warn = mock(() => undefined);
    const useCase = createUseCase(fixture.now, enqueueRebuildJobs, warn);

    const result = await useCase.execute(assignmentInput(fixture.employmentId, AssignmentType.Supervising));

    expect(result.result.id).toBeGreaterThan(0);
    expect(await assignmentRows()).toHaveLength(1);
    expect(await auditRows()).toHaveLength(1);
    expect(await dirtyRows()).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ afterCommit: "user_document.outbox.wake_up", err: wakeFailure, mode: "bestEffort" }),
      "best-effort afterCommit task failed",
    );
  });

  test("commits lifecycle changes and records no-op intent without new Dirty or rewritten periods", async () => {
    const fixture = await seedScenario();
    const enqueueRebuildJobs = mockRebuildQueue();
    const create = createUseCase(fixture.now, enqueueRebuildJobs);
    const created = await create.execute(assignmentInput(fixture.employmentId, AssignmentType.Head));
    enqueueRebuildJobs.mockClear();
    const lifecycle = createLifecycleUseCase(fixture.now, enqueueRebuildJobs);

    for (const [command, changed] of [
      ["pause", true],
      ["pause", false],
      ["resume", true],
      ["end", true],
      ["end", false],
    ] as const) {
      const result = await lifecycle.execute({ id: created.result.id, command });
      expect(result).toEqual({ changed, result: null });
    }

    expect(
      await getHarness()
        .db.select({
          status: organizationResponsibilityAssignments.status,
          startTime: organizationResponsibilityAssignments.startTime,
          endTime: organizationResponsibilityAssignments.endTime,
        })
        .from(organizationResponsibilityAssignments),
    ).toEqual([{ status: AssignmentStatus.Disable, startTime: fixture.now, endTime: fixture.now }]);
    expect((await auditActions()).map((row) => row.action)).toEqual([
      "admin.organization_responsibility_assignment.create",
      "admin.organization_responsibility_assignment.pause",
      "admin.organization_responsibility_assignment.pause",
      "admin.organization_responsibility_assignment.resume",
      "admin.organization_responsibility_assignment.end",
      "admin.organization_responsibility_assignment.end",
    ]);
    expect(await dirtyRows()).toHaveLength(1);
    expect(enqueueRebuildJobs).toHaveBeenCalledTimes(3);
    const dirty = await dirtyRows();
    expect(dirty[0]!.version).toBe("4");
    const audits = await auditRows();
    expect(audits).toMatchObject([true, true, false, true, true, false].map((changed) => ({ details: { changed } })));
    for (const command of ["pause", "resume"] as const) {
      expect(await captureRejection(lifecycle.execute({ id: created.result.id, command }))).toMatchObject({
        httpStatus: 409,
      });
    }
    expect(await auditRows()).toEqual(audits);
    const later = createLifecycleUseCase(new Date(fixture.now.getTime() + 60_000), enqueueRebuildJobs);
    expect(await later.execute({ id: created.result.id, command: "end" })).toEqual({ changed: false, result: null });
    const ended = await assignmentRows();
    expect(ended[0]!.endTime).toEqual(fixture.now);
    expect(await dirtyRows()).toEqual(dirty);
  });

  test("authorizes scoped HR lifecycle across roots before idempotency with atomic audit and Dirty writes", async () => {
    const { fixture, producer: enqueueRebuildJobs, assignmentId } = await createHeadScenario();
    await clearAssignmentEffects(enqueueRebuildJobs);
    const lifecycle = createRawLifecycleUseCase(fixture.now, enqueueRebuildJobs);
    const crossRootAuthorization = await authorizeBothEndpoints(fixture);

    for (const command of ["pause", "resume", "end"] as const) {
      const changed = await lifecycle.execute({ id: assignmentId, command }, { authorization: crossRootAuthorization });
      expect(changed).toEqual({ changed: true, result: null });
    }

    expect(await assignmentStatuses()).toEqual([{ status: AssignmentStatus.Disable }]);
    expect(await auditActions()).toEqual([
      { action: "admin.organization_responsibility_assignment.pause" },
      { action: "admin.organization_responsibility_assignment.resume" },
      { action: "admin.organization_responsibility_assignment.end" },
    ]);
    expect(await dirtyRows()).toHaveLength(1);
    expect(enqueueRebuildJobs).toHaveBeenCalledTimes(3);

    for (const organizationIds of [[fixture.holderOrganizationId], [fixture.targetOrganizationId], []]) {
      const reducedAuthorization = await createHrOrganizationResponsibilityAuthorization(organizationIds);
      expect(
        await lifecycle
          .execute({ id: assignmentId, command: "end" }, { authorization: reducedAuthorization })
          .catch((error) => error),
      ).toBeInstanceOf(OrganizationResponsibilityAssignmentNotFoundError);
    }
    expect(
      await lifecycle
        .execute({ id: assignmentId + 10_000, command: "pause" }, { authorization: crossRootAuthorization })
        .catch((error) => error),
    ).toBeInstanceOf(OrganizationResponsibilityAssignmentNotFoundError);
    expect(await auditActions()).toHaveLength(3);
    expect(await dirtyRows()).toHaveLength(1);
    expect(enqueueRebuildJobs).toHaveBeenCalledTimes(3);
  });

  test("serializes concurrent Pause requests and records both intents with one change", async () => {
    const { fixture, producer: enqueueRebuildJobs, assignmentId } = await createHeadScenario();
    await clearAssignmentEffects(enqueueRebuildJobs);
    const lifecycle = createLifecycleUseCase(fixture.now, enqueueRebuildJobs);

    const results = await Promise.all([
      lifecycle.execute({ id: assignmentId, command: "pause" }),
      lifecycle.execute({ id: assignmentId, command: "pause" }),
    ]);
    expect(results.map((result) => result.changed).sort()).toEqual([false, true]);
    expect(results.map((result) => result.result)).toEqual([null, null]);

    expect(await assignmentStatuses()).toEqual([{ status: AssignmentStatus.Pause }]);
    expect(await auditActions()).toEqual([
      { action: "admin.organization_responsibility_assignment.pause" },
      { action: "admin.organization_responsibility_assignment.pause" },
    ]);
    expect(await dirtyRows()).toHaveLength(1);
    expect(enqueueRebuildJobs).toHaveBeenCalled();
  });

  test("atomically pauses an Employment and all selected Assignments with durable source receipts", async () => {
    const fixture = await seedScenario();
    const enqueueRebuildJobs = mockRebuildQueue();
    await getHarness()
      .db.insert(organizationResponsibilityAssignments)
      .values([assignmentSeed(fixture, AssignmentType.Head), assignmentSeed(fixture, AssignmentType.Supervising)]);

    const lifecycle = createEmploymentAvailabilityUseCase(fixture.now, enqueueRebuildJobs);
    expect(
      await lifecycle.execute(
        { command: "pause", employmentId: fixture.employmentId },
        {
          auditContext: {
            actorType: "admin",
            actorUserId: fixture.userId,
            requestId: "req-parent-pause",
            traceId: "trace-parent-pause",
          },
        },
      ),
    ).toEqual({ changed: true, result: null });

    expect(await employmentStatuses(eq(employments.id, fixture.employmentId))).toEqual([
      { status: EmploymentStatus.Pause },
    ]);
    expect(await assignmentStatuses()).toEqual([
      { status: AssignmentStatus.Pause },
      { status: AssignmentStatus.Pause },
    ]);
    expect(await auditDetails()).toEqual([
      expect.objectContaining({
        action: "admin.organization_responsibility_assignment.pause",
        details: expect.objectContaining({
          cause: { action: "pause", employmentId: fixture.employmentId, kind: "employment" },
        }),
      }),
      expect.objectContaining({
        action: "admin.organization_responsibility_assignment.pause",
        details: expect.objectContaining({
          cause: { action: "pause", employmentId: fixture.employmentId, kind: "employment" },
        }),
      }),
      expect.objectContaining({ action: "admin.employment.pause" }),
    ]);
    await expectCompletedUserDocumentSources(getHarness().db, fixture.userId, [
      "employment",
      "organization-responsibility-assignment",
    ]);
    expect(enqueueRebuildJobs).toHaveBeenCalled();
  });

  test("rolls back the Employment cascade and its Assignment audit when the parent audit fails", async () => {
    const { fixture, producer: enqueueRebuildJobs, assignmentId } = await createHeadScenario();
    await clearAssignmentEffects(enqueueRebuildJobs);
    const expected = new Error("parent audit unavailable");
    const parentPause = availabilityCommand(createUnitOfWork(fixture.now, enqueueRebuildJobs), (tx) => {
      const participants = bindChangeEmploymentAvailabilityParticipants(tx);
      return {
        ...participants,
        auditLogWriter: {
          ...participants.auditLogWriter,
          recordAuditLog: async (input) => {
            if (input.action === "admin.employment.pause") throw expected;
            await participants.auditLogWriter.recordAuditLog(input);
          },
        },
      };
    });

    expect(await captureRejection(parentPause.execute({ command: "pause", employmentId: fixture.employmentId }))).toBe(
      expected,
    );
    expect(await employmentStatuses(eq(employments.id, fixture.employmentId))).toEqual([
      { status: EmploymentStatus.Enable },
    ]);
    expect(await assignmentStatuses(assignmentId)).toEqual([{ status: AssignmentStatus.Enable }]);
    expect(await auditRows()).toEqual([]);
    expect(await dirtyRows()).toEqual([]);
    expect(enqueueRebuildJobs).not.toHaveBeenCalled();
  });

  test("does not resurrect or re-audit an Assignment End that wins a row-lock race with parent Pause", async () => {
    const { fixture, producer: enqueueRebuildJobs, assignmentId } = await createHeadScenario();
    await clearAssignmentEffects(enqueueRebuildJobs);

    const directEndReachedAudit = Promise.withResolvers<void>();
    const releaseDirectEnd = Promise.withResolvers<void>();
    const directEnd = withTestFullOrganizationResponsibilityAuthorization(
      assignmentLifecycleCommand(createUnitOfWork(fixture.now, enqueueRebuildJobs), (tx) => {
        const participants = bindManageOrganizationResponsibilityAssignmentLifecycleParticipants(tx);
        return {
          ...participants,
          auditLogWriter: {
            ...participants.auditLogWriter,
            recordAuditLog: async (input) => {
              directEndReachedAudit.resolve();
              await releaseDirectEnd.promise;
              await participants.auditLogWriter.recordAuditLog(input);
            },
          },
        };
      }),
    );
    const parentPause = createEmploymentAvailabilityUseCase(fixture.now, enqueueRebuildJobs);

    const direct = directEnd.execute({ command: "end", id: assignmentId });
    let parent: ReturnType<typeof parentPause.execute> | undefined;
    try {
      await waitForGateOrOperationFailure(
        directEndReachedAudit.promise,
        direct,
        "direct End did not acquire the Assignment row lock",
      );
      parent = parentPause.execute({ command: "pause", employmentId: fixture.employmentId });
      await waitForPostgresLock(getHarness().sql, "organization_responsibility_assignment");
      releaseDirectEnd.resolve();
      expect(await direct).toEqual({ changed: true, result: null });
      expect(await parent).toEqual({ changed: true, result: null });
    } finally {
      releaseDirectEnd.resolve();
      await direct.catch(() => undefined);
      await parent?.catch(() => undefined);
    }

    expect(await assignmentEndFacts(assignmentId)).toEqual([
      { endTime: fixture.now, status: AssignmentStatus.Disable },
    ]);
    expect(await auditActions()).toEqual([
      { action: "admin.organization_responsibility_assignment.end" },
      { action: "admin.employment.pause" },
    ]);
  });

  test("ends an Employment and every Open Assignment at one transaction time", async () => {
    const { fixture, producer: enqueueRebuildJobs, assignmentId } = await createHeadScenario();
    await clearAssignmentEffects(enqueueRebuildJobs);

    const { endEmployment } = directoryCommands(
      fixture.now,
      createUnitOfWork(fixture.now, enqueueRebuildJobs),
    ).employment;
    await endEmployment.execute({ employmentId: fixture.employmentId });

    expect(
      await getHarness()
        .db.select({ endTime: employments.endTime, status: employments.status })
        .from(employments)
        .where(eq(employments.id, fixture.employmentId)),
    ).toEqual([{ endTime: "2026-08-20", status: EmploymentStatus.Disable }]);
    expect(await assignmentEndFacts(assignmentId)).toEqual([
      { endTime: fixture.now, status: AssignmentStatus.Disable },
    ]);
    expect(await auditDetails()).toEqual([
      expect.objectContaining({
        action: "admin.organization_responsibility_assignment.end",
        details: expect.objectContaining({
          cause: { action: "end", employmentId: fixture.employmentId, kind: "employment" },
        }),
      }),
      expect.objectContaining({ action: "admin.employment.end" }),
    ]);
    await expectCompletedUserDocumentSources(getHarness().db, fixture.userId, [
      "employment",
      "organization-responsibility-assignment",
    ]);
    expect(enqueueRebuildJobs).toHaveBeenCalled();
  });

  test("ends old responsibilities on Transfer without inheriting them into the new Employment", async () => {
    const fixture = await seedScenario();
    const enqueueRebuildJobs = mockRebuildQueue();
    const created = await createUseCase(fixture.now, enqueueRebuildJobs).execute(
      assignmentInput(fixture.employmentId, AssignmentType.Supervising),
    );
    await clearAssignmentEffects(enqueueRebuildJobs);

    const { transferEmployment } = directoryCommands(
      fixture.now,
      createUnitOfWork(fixture.now, enqueueRebuildJobs),
    ).employment;
    const result = await transferEmployment.execute({
      employmentId: fixture.employmentId,
      newOrgCode: "TARGET",
      newPosCode: "SECOND",
      isPrimary: false,
    });

    expect(await assignmentStatuses(created.result.id)).toEqual([{ status: AssignmentStatus.Disable }]);
    expect(
      await getHarness()
        .db.select({ id: organizationResponsibilityAssignments.id })
        .from(organizationResponsibilityAssignments)
        .where(eq(organizationResponsibilityAssignments.employmentId, result.result.id)),
    ).toEqual([]);
    expect(
      await auditDetailsOnly().where(eq(auditLogs.action, "admin.organization_responsibility_assignment.end")),
    ).toEqual([
      expect.objectContaining({
        details: expect.objectContaining({
          cause: { action: "transfer", employmentId: fixture.employmentId, kind: "employment" },
        }),
      }),
    ]);
    expect(enqueueRebuildJobs).toHaveBeenCalled();
  });

  test("rejects scoped HR resignation when production readers find any out-of-scope Open Employment", async () => {
    const fixture = await seedScenario();
    const outsidePosition = await seedPosition(getHarness().db, {
      posCode: "OUTSIDE",
      posName: "Outside Position",
      status: PositionStatus.Enable,
    });
    const outsideEmployment = await seedEmployment(getHarness().db, {
      userId: fixture.userId,
      orgId: fixture.targetOrganizationId,
      posId: outsidePosition.id,
      status: EmploymentStatus.Enable,
      startTime: "2026-08-19",
    });
    const enqueueRebuildJobs = mockRebuildQueue();
    const userRepository = createAdminApiRepositories(getHarness().db).user;
    const subject = await userRepository.getUserByUsernameForAdmin("holder");
    if (subject === null) throw new Error("mixed-scope resignation fixture user is missing");
    const revokeUserSessions = mock(async () => undefined);
    const resign = resignCommand(fixture.now, enqueueRebuildJobs, subject.subjectIdentifier, revokeUserSessions);

    expect(
      await captureRejection(
        resign.execute({ username: "holder" }, { authorization: await createHolderRootUserAuthorization(fixture) }),
      ),
    ).toMatchObject({ httpStatus: 403 });
    expect(
      await getHarness()
        .db.select({ endTime: employments.endTime, id: employments.id, status: employments.status })
        .from(employments)
        .where(eq(employments.userId, fixture.userId))
        .orderBy(employments.id),
    ).toEqual([
      { endTime: null, id: fixture.employmentId, status: EmploymentStatus.Enable },
      { endTime: null, id: outsideEmployment.id, status: EmploymentStatus.Enable },
    ]);
    expect(await userStatuses(fixture.userId)).toEqual([{ status: UserStatus.Enable }]);
    expect(await auditRows()).toEqual([]);
    expect(await dirtyRows()).toEqual([]);
    expect(await transitionRows()).toEqual([]);
    expect(enqueueRebuildJobs).not.toHaveBeenCalled();
    expect(revokeUserSessions).not.toHaveBeenCalled();
  });

  test("rejects every zero-Open non-retry User through production readers without writes", async () => {
    const fixture = await seedScenario();
    await getHarness()
      .db.update(employments)
      .set({ endTime: "2026-08-20", status: EmploymentStatus.Disable })
      .where(eq(employments.id, fixture.employmentId));
    await getHarness()
      .db.update(employments)
      .set({ endTime: "2026-08-20", orgId: fixture.targetOrganizationId, status: EmploymentStatus.Disable })
      .where(eq(employments.id, fixture.secondEmploymentId));
    await getHarness().db.update(users).set({ status: UserStatus.Disable }).where(eq(users.id, fixture.secondUserId));

    const enqueueRebuildJobs = mockRebuildQueue();
    const revokeUserSessions = mock(async () => undefined);
    const userRepository = createAdminApiRepositories(getHarness().db).user;
    const holder = await userRepository.getUserByUsernameForAdmin("holder");
    const secondHolder = await userRepository.getUserByUsernameForAdmin("second-holder");
    if (holder === null || secondHolder === null) throw new Error("zero-Open resignation fixture user is missing");
    const createResign = (subjectIdentifier: string) =>
      resignCommand(fixture.now, enqueueRebuildJobs, subjectIdentifier, revokeUserSessions);
    const authorization = await createHolderRootUserAuthorization(fixture);

    const enableFailure = await captureRejection(
      createResign(holder.subjectIdentifier).execute({ username: "holder" }, { authorization }),
    );
    await getHarness().db.update(users).set({ status: UserStatus.Pause }).where(eq(users.id, fixture.userId));
    const pauseFailure = await captureRejection(
      createResign(holder.subjectIdentifier).execute({ username: "holder" }, { authorization }),
    );
    const disableWithoutInScopeHistoryFailure = await captureRejection(
      createResign(secondHolder.subjectIdentifier).execute({ username: "second-holder" }, { authorization }),
    );

    expect(enableFailure).toMatchObject({ httpStatus: 403 });
    expect(pauseFailure).toMatchObject({ httpStatus: 403 });
    expect(disableWithoutInScopeHistoryFailure).toMatchObject({ httpStatus: 403 });
    expect(
      await getHarness()
        .db.select({ id: users.id, status: users.status })
        .from(users)
        .where(inArray(users.id, [fixture.userId, fixture.secondUserId]))
        .orderBy(users.id),
    ).toEqual([
      { id: fixture.userId, status: UserStatus.Pause },
      { id: fixture.secondUserId, status: UserStatus.Disable },
    ]);
    expect(await auditRows()).toEqual([]);
    expect(await dirtyRows()).toEqual([]);
    expect(await transitionRows()).toEqual([]);
    expect(enqueueRebuildJobs).not.toHaveBeenCalled();
    expect(revokeUserSessions).not.toHaveBeenCalled();
  });

  test("atomically commits scoped HR resignation through production Subject Access and accepts only its completed retry", async () => {
    const fixture = await seedScenario();
    const secondResignationPosition = await seedPosition(getHarness().db, {
      posCode: "RESIGN_SECOND",
      posName: "Second Resignation Position",
      status: PositionStatus.Enable,
    });
    const secondResignationEmployment = await seedEmployment(getHarness().db, {
      userId: fixture.userId,
      orgId: fixture.holderRootOrganizationId,
      posId: secondResignationPosition.id,
      status: EmploymentStatus.Enable,
      startTime: "2026-08-20",
    });
    const enqueueRebuildJobs = mockRebuildQueue();
    const create = createUseCase(fixture.now, enqueueRebuildJobs);
    await create.execute(assignmentInput(fixture.employmentId, AssignmentType.Head));
    await create.execute(assignmentInput(fixture.employmentId, AssignmentType.Supervising, "HOLDER_ROOT"));
    await create.execute(assignmentInput(secondResignationEmployment.id, AssignmentType.Supervising));
    await clearAssignmentEffects(enqueueRebuildJobs);

    const userRepository = createAdminApiRepositories(getHarness().db).user;
    const subject = await userRepository.getUserByUsernameForAdmin("holder");
    if (subject === null) throw new Error("resignation fixture user is missing");
    const authorization = await createHolderRootUserAuthorization(fixture);
    const committedSnapshots: Array<{
      employmentStatuses: EmploymentStatus[];
      userStatus: UserStatus;
    }> = [];
    const revokeUserSessions = mock(async () => {
      const employmentRecords = await employmentStatuses(eq(employments.userId, fixture.userId)).orderBy(
        employments.id,
      );
      const [userRow] = await userStatuses(fixture.userId);
      committedSnapshots.push({
        employmentStatuses: employmentRecords.map((row) => row.status),
        userStatus: userRow!.status,
      });
      throw new Error("session revocation unavailable");
    });
    const resign = resignCommand(fixture.now, enqueueRebuildJobs, subject.subjectIdentifier, revokeUserSessions);

    expect(await resign.execute({ username: "holder" }, { authorization })).toEqual({ changed: true, result: null });

    expect(await assignmentStatuses()).toEqual([
      { status: AssignmentStatus.Disable },
      { status: AssignmentStatus.Disable },
      { status: AssignmentStatus.Disable },
    ]);
    expect(await userStatuses(fixture.userId)).toEqual([{ status: UserStatus.Disable }]);
    expect(
      await getHarness()
        .db.select({ endTime: employments.endTime, isPrimary: employments.isPrimary, status: employments.status })
        .from(employments)
        .where(eq(employments.userId, fixture.userId))
        .orderBy(employments.id),
    ).toEqual([
      { endTime: "2026-08-20", isPrimary: false, status: EmploymentStatus.Disable },
      { endTime: "2026-08-20", isPrimary: false, status: EmploymentStatus.Disable },
    ]);
    expect(
      await auditDetailsOnly().where(eq(auditLogs.action, "admin.organization_responsibility_assignment.end")),
    ).toEqual([
      expect.objectContaining({
        details: expect.objectContaining({ cause: { action: "resignation", kind: "user", userId: fixture.userId } }),
      }),
      expect.objectContaining({
        details: expect.objectContaining({ cause: { action: "resignation", kind: "user", userId: fixture.userId } }),
      }),
      expect.objectContaining({
        details: expect.objectContaining({ cause: { action: "resignation", kind: "user", userId: fixture.userId } }),
      }),
    ]);
    await expectCompletedUserDocumentSources(getHarness().db, fixture.userId, [
      "user",
      "employment",
      "organization-responsibility-assignment",
    ]);
    expect(await auditActions().where(eq(auditLogs.action, "admin.employment.resign_user"))).toEqual([
      { action: "admin.employment.resign_user" },
    ]);
    expect(enqueueRebuildJobs).toHaveBeenCalled();
    expect(committedSnapshots).toEqual([
      {
        employmentStatuses: [EmploymentStatus.Disable, EmploymentStatus.Disable],
        userStatus: UserStatus.Disable,
      },
    ]);
    expect(
      await getHarness()
        .db.select({ status: subjectAccessTransitions.status, targetState: subjectAccessTransitions.targetState })
        .from(subjectAccessTransitions),
    ).toEqual([{ status: "committed", targetState: "disabled" }]);

    const auditRowsBeforeRetry = await auditRows();
    const dirtyRowsBeforeRetry = await dirtyRows();
    expect(await resign.execute({ username: "holder" }, { authorization })).toEqual({ changed: false, result: null });
    const auditRowsAfterRetry = await auditRows();
    expect(auditRowsAfterRetry).toHaveLength(auditRowsBeforeRetry.length + 1);
    expect(auditRowsAfterRetry.at(-1)).toMatchObject({
      action: "admin.employment.resign_user",
      details: { changed: false },
    });
    expect(await dirtyRows()).toEqual(dirtyRowsBeforeRetry);
    expect(enqueueRebuildJobs).toHaveBeenCalled();
    expect(revokeUserSessions).toHaveBeenCalledTimes(2);
    expect(committedSnapshots).toEqual([
      {
        employmentStatuses: [EmploymentStatus.Disable, EmploymentStatus.Disable],
        userStatus: UserStatus.Disable,
      },
      {
        employmentStatuses: [EmploymentStatus.Disable, EmploymentStatus.Disable],
        userStatus: UserStatus.Disable,
      },
    ]);
    expect(
      await getHarness()
        .db.select({ status: subjectAccessTransitions.status, targetState: subjectAccessTransitions.targetState })
        .from(subjectAccessTransitions),
    ).toEqual([
      { status: "committed", targetState: "disabled" },
      { status: "committed", targetState: "disabled" },
    ]);
  });

  test("rolls back every resignation database fact when the final business audit fails", async () => {
    const { fixture, producer: enqueueRebuildJobs, assignmentId } = await createHeadScenario();
    await clearAssignmentEffects(enqueueRebuildJobs);

    const userRepository = createAdminApiRepositories(getHarness().db).user;
    const subject = await userRepository.getUserByUsernameForAdmin("holder");
    if (subject === null) throw new Error("resignation rollback fixture user is missing");
    const authorization = await createHolderRootUserAuthorization(fixture);
    const expected = new Error("resignation audit unavailable");
    const revokeUserSessions = mock(async () => undefined);
    const resign = resignCommand(
      fixture.now,
      enqueueRebuildJobs,
      subject.subjectIdentifier,
      revokeUserSessions,
      (tx) => ({
        auditService: {
          ...tx.auditService,
          recordAuditLog: async (input) => {
            if (input.action === "admin.employment.resign_user") throw expected;
            await tx.auditService.recordAuditLog(input);
          },
        },
      }),
    );

    expect(await captureRejection(resign.execute({ username: "holder" }, { authorization }))).toBe(expected);
    expect(
      await getHarness()
        .db.select({ endTime: employments.endTime, status: employments.status })
        .from(employments)
        .where(eq(employments.id, fixture.employmentId)),
    ).toEqual([{ endTime: null, status: EmploymentStatus.Enable }]);
    expect(await assignmentEndFacts(assignmentId)).toEqual([{ endTime: null, status: AssignmentStatus.Enable }]);
    expect(await userStatuses(fixture.userId)).toEqual([{ status: UserStatus.Enable }]);
    expect(await auditRows()).toEqual([]);
    expect(await dirtyRows()).toEqual([]);
    expect(
      await getHarness()
        .db.select({ status: subjectAccessTransitions.status, targetState: subjectAccessTransitions.targetState })
        .from(subjectAccessTransitions),
    ).toEqual([{ status: "rolled_back", targetState: "rollback" }]);
    expect(enqueueRebuildJobs).not.toHaveBeenCalled();
    expect(revokeUserSessions).not.toHaveBeenCalled();
  });

  test("guards an Organization by all descendant Open targets while ignoring enabled descendants and Ended history", async () => {
    const fixture = await seedScenario();
    const repository = createAdminApiRepositories(getHarness().db).organizationResponsibility;

    expect(await repository.hasOpenAssignmentTargetingOrganizationSubtree(fixture.holderRootOrganizationId)).toBe(
      false,
    );
    const [created] = await getHarness()
      .db.insert(organizationResponsibilityAssignments)
      .values(assignmentSeed(fixture, AssignmentType.Head, { targetOrganizationId: fixture.holderOrganizationId }))
      .returning({ id: organizationResponsibilityAssignments.id });
    expect(await repository.hasOpenAssignmentTargetingOrganizationSubtree(fixture.holderRootOrganizationId)).toBe(true);
    await getHarness()
      .db.update(organizationResponsibilityAssignments)
      .set({ endTime: fixture.now, status: AssignmentStatus.Disable })
      .where(eq(organizationResponsibilityAssignments.id, created!.id));
    expect(await repository.hasOpenAssignmentTargetingOrganizationSubtree(fixture.holderRootOrganizationId)).toBe(
      false,
    );
  });

  test("serializes direct Resume then Pause and leaves ordinary parents unlocked", async () => {
    const { fixture, producer, assignmentId } = await createHeadScenario();
    const lifecycle = createLifecycleUseCase(fixture.now, producer);
    await lifecycle.execute({ id: assignmentId, command: "pause" });
    await clearAssignmentEffects(producer);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const gated = withTestFullOrganizationResponsibilityAuthorization(
      assignmentLifecycleCommand(createUnitOfWork(fixture.now, producer), (tx) => {
        const participants = bindManageOrganizationResponsibilityAssignmentLifecycleParticipants(tx);
        return {
          ...participants,
          auditLogWriter: {
            ...participants.auditLogWriter,
            recordAuditLog: async (input) => {
              await participants.auditLogWriter.recordAuditLog(input);
              entered.resolve();
              await release.promise;
            },
          },
        };
      }),
    );
    const resume = gated.execute({ id: assignmentId, command: "resume" });
    let pause: ReturnType<typeof lifecycle.execute> | undefined;
    try {
      await waitForGateOrOperationFailure(entered.promise, resume, "Resume did not reach its audit gate");
      pause = lifecycle.execute({ id: assignmentId, command: "pause" });
      await waitForPostgresLock(getHarness().sql, "organization_responsibility_assignment");
      await getHarness().sql.begin(async (tx) => {
        await tx`select id from employment where id = ${fixture.employmentId} for update nowait`;
        await tx`select id from organization where id in (${fixture.holderOrganizationId}, ${fixture.targetOrganizationId}) for update nowait`;
        await tx`select id from "user" where id = ${fixture.userId} for update nowait`;
      });
    } finally {
      release.resolve();
      await Promise.allSettled([resume, ...(pause ? [pause] : [])]);
    }
    expect(await resume).toEqual({ changed: true, result: null });
    expect(await pause).toEqual({ changed: true, result: null });
    const rows = await assignmentRows();
    expect(rows[0]!.status).toBe(AssignmentStatus.Pause);
    const audits = await auditRows();
    expect(audits.map((row) => row.action)).toEqual([
      "admin.organization_responsibility_assignment.resume",
      "admin.organization_responsibility_assignment.pause",
    ]);
    const dirty = await dirtyRows();
    expect(dirty[0]!.version).toBe("2");
    expect(producer).toHaveBeenCalledTimes(2);
  });

  test("proves Employment-Pause-vs-Assignment-Resume is optimistic and fails closed after the accepted anomaly", async () => {
    const { fixture, producer: enqueueRebuildJobs, assignmentId } = await createHeadScenario();
    const assignmentLifecycle = createLifecycleUseCase(fixture.now, enqueueRebuildJobs);
    await assignmentLifecycle.execute({ command: "pause", id: assignmentId });

    const parentReachedAudit = Promise.withResolvers<void>();
    const releaseParent = Promise.withResolvers<void>();
    const parentUnitOfWork = createUnitOfWork(fixture.now, enqueueRebuildJobs);
    const parentPause = availabilityCommand(parentUnitOfWork, (tx) => {
      const participants = bindChangeEmploymentAvailabilityParticipants(tx);
      return {
        ...participants,
        auditLogWriter: {
          ...participants.auditLogWriter,
          recordAuditLog: async (input) => {
            if (input.action === "admin.employment.pause") {
              parentReachedAudit.resolve();
              await releaseParent.promise;
            }
            await participants.auditLogWriter.recordAuditLog(input);
          },
        },
      };
    });

    const parent = parentPause.execute({ command: "pause", employmentId: fixture.employmentId });
    try {
      await waitForGateOrOperationFailure(
        parentReachedAudit.promise,
        parent,
        "Employment Pause did not complete its Assignment cascade statement",
      );
      await assignmentLifecycle.execute({ command: "resume", id: assignmentId });
      releaseParent.resolve();
      await parent;
    } finally {
      releaseParent.resolve();
      await parent.catch(() => undefined);
    }

    expect(await employmentStatuses(eq(employments.id, fixture.employmentId))).toEqual([
      { status: EmploymentStatus.Pause },
    ]);
    expect(await assignmentStatuses(assignmentId)).toEqual([{ status: AssignmentStatus.Enable }]);

    const service = assignmentReads();
    await expectAssignmentReadsToFailClosed(service, assignmentId, "parent lifecycle is invalid");
  });

  test("rolls back Organization Pause when a concurrent Assignment commits before the final writer guard", async () => {
    const fixture = await seedScenario();
    const enqueueRebuildJobs = mockRebuildQueue();
    const parentReachedMutation = Promise.withResolvers<void>();
    const releaseParent = Promise.withResolvers<void>();
    const parentUnitOfWork = createUnitOfWork(fixture.now, enqueueRebuildJobs);
    let guardCalls = 0;
    const organizationService = createOrganizationCommand(parentUnitOfWork, (tx) => ({
      responsibilityParentLifecycle: {
        ...tx.responsibilityParentLifecycle,
        async assertNoOpenAssignmentsTargetingOrganizationSubtree(input) {
          if (++guardCalls === 2) {
            parentReachedMutation.resolve();
            await releaseParent.promise;
          }
          await tx.responsibilityParentLifecycle.assertNoOpenAssignmentsTargetingOrganizationSubtree(input);
        },
      },
    }));

    const inventory = async () => {
      const [row] = await getHarness().sql`SELECT
        (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM organization t) AS organizations,
        (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM audit_log t) AS audits,
        (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM user_document_outbox t) AS user_outbox,
        (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM organization_document_outbox t) AS organization_outbox`;
      return row;
    };
    const parent = organizationService.updateOrganizationStatus("TARGET", OrganizationStatus.Pause);
    let createdId: number | undefined;
    let parentFailure: unknown;
    let committedBeforeParent: Awaited<ReturnType<typeof inventory>>;
    try {
      await waitForGateOrOperationFailure(
        parentReachedMutation.promise,
        parent,
        "Organization Pause did not pass its subtree guard",
      );
      createdId = (await createHeadAssignment(fixture, enqueueRebuildJobs)).result.id;
      committedBeforeParent = await inventory();
      releaseParent.resolve();
      try {
        await parent;
      } catch (error) {
        parentFailure = error;
      }
    } finally {
      releaseParent.resolve();
      await parent.catch(() => undefined);
    }

    expect(parentFailure).toBeInstanceOf(OrganizationHasOpenResponsibilityAssignmentError);
    expect(await inventory()).toEqual(committedBeforeParent!);
    expect(createdId).toBeNumber();
    expect(await organizationStatuses(fixture.targetOrganizationId)).toEqual([{ status: OrganizationStatus.Enable }]);
    const service = assignmentReads();
    const detail = await service.detailAssignment({ id: createdId! });
    expect(detail.id).toBe(createdId!);
  });

  test("proves Organization-Pause-vs-Create is optimistic after the final writer guard", async () => {
    const fixture = await seedScenario();
    const enqueueRebuildJobs = mockRebuildQueue();
    const parentReachedMutation = Promise.withResolvers<void>();
    const releaseParent = Promise.withResolvers<void>();
    const parentUnitOfWork = createUnitOfWork(fixture.now, enqueueRebuildJobs);
    let guardCalls = 0;
    const organizationService = createOrganizationCommand(parentUnitOfWork, (tx) => ({
      responsibilityParentLifecycle: {
        ...tx.responsibilityParentLifecycle,
        async assertNoOpenAssignmentsTargetingOrganizationSubtree(input) {
          await tx.responsibilityParentLifecycle.assertNoOpenAssignmentsTargetingOrganizationSubtree(input);
          if (++guardCalls === 2) {
            parentReachedMutation.resolve();
            await releaseParent.promise;
          }
        },
      },
    }));

    const parent = organizationService.updateOrganizationStatus("TARGET", OrganizationStatus.Pause);
    let createdId: number | undefined;
    try {
      await waitForGateOrOperationFailure(
        parentReachedMutation.promise,
        parent,
        "Organization Pause did not pass its subtree guard",
      );
      createdId = (await createHeadAssignment(fixture, enqueueRebuildJobs)).result.id;
      releaseParent.resolve();
      await parent;
    } finally {
      releaseParent.resolve();
      await parent.catch(() => undefined);
    }

    expect(createdId).toBeNumber();
    expect(await organizationStatuses(fixture.targetOrganizationId)).toEqual([{ status: OrganizationStatus.Pause }]);

    const service = assignmentReads();
    await expectAssignmentReadsToFailClosed(service, createdId!, "parent lifecycle is invalid");
  });

  test("rolls back scoped HR lifecycle state when its audit write fails", async () => {
    const fixture = await seedScenario();
    const enqueueRebuildJobs = mockRebuildQueue();
    const create = createUseCase(fixture.now, enqueueRebuildJobs);
    const assignment = await create.execute(assignmentInput(fixture.employmentId, AssignmentType.Head));
    await clearAssignmentEffects(enqueueRebuildJobs);
    const auditFailure = new Error("audit unavailable");
    const unitOfWork = createUnitOfWork(fixture.now, enqueueRebuildJobs);
    const lifecycle = assignmentLifecycleCommand(unitOfWork, (tx) => {
      const participants = bindManageOrganizationResponsibilityAssignmentLifecycleParticipants(tx);
      return {
        ...participants,
        auditLogWriter: {
          ...participants.auditLogWriter,
          recordAuditLog: async () => {
            throw auditFailure;
          },
        },
      };
    });
    const authorization = await authorizeBothEndpoints(fixture);

    expect(
      await captureRejection(lifecycle.execute({ id: assignment.result.id, command: "pause" }, { authorization })),
    ).toBe(auditFailure);

    expect(await assignmentStatuses()).toEqual([{ status: AssignmentStatus.Enable }]);
    expect(await auditRows()).toEqual([]);
    expect(await dirtyRows()).toEqual([]);
    expect(enqueueRebuildJobs).not.toHaveBeenCalled();
  });

  test("rolls back direct End, its audit and Dirty when invalidation fails after writing", async () => {
    const { fixture, producer, assignmentId } = await createHeadScenario();
    const before = await assignmentFacts();
    producer.mockClear();
    const sentinel = new Error("fail after real dirty write");
    const { source } = createUnitOfWork(fixture.now, producer);
    const command = withTestFullOrganizationResponsibilityAuthorization(
      createManageOrganizationResponsibilityAssignmentLifecycleUseCase({
        ...source,
        recordUserDocumentChanges: failAfter(source.recordUserDocumentChanges, sentinel),
      }),
    );
    expect(await captureRejection(command.execute({ id: assignmentId, command: "end" }))).toBe(sentinel);
    expect(await assignmentFacts()).toEqual(before);
    expect(producer).not.toHaveBeenCalled();
  });

  test("paginates multiple Open supervising holders with an opaque stable-ID cursor", async () => {
    const fixture = await seedScenario();
    const producer = mockRebuildQueue();
    const useCase = createUseCase(fixture.now, producer);
    for (const employmentId of [fixture.employmentId, fixture.secondEmploymentId]) {
      await useCase.execute(assignmentInput(employmentId, AssignmentType.Supervising));
    }
    const service = assignmentReads();

    const firstPage = await service.listAssignments({ orgCode: "TARGET", limit: 1 });
    expect(firstPage.items).toHaveLength(1);
    expect(firstPage.nextCursor).toBe(String(firstPage.items[0]!.id));
    const secondPage = await service.listAssignments({ orgCode: "TARGET", cursor: firstPage.nextCursor!, limit: 1 });
    expect(secondPage.items).toHaveLength(1);
    expect(secondPage.items[0]!.id).toBeLessThan(firstPage.items[0]!.id);
    expect(secondPage.nextCursor).toBeNull();
  });

  test("filters holders by name or account before counting, paging and applying HR scope", async () => {
    const fixture = await seedScenario();
    const outsideRoot = await seedOrganization(getHarness().db, { orgCode: "OUTSIDE_ROOT" });
    await getHarness()
      .db.update(users)
      .set({ name: "王小明", username: "account_A%7" })
      .where(eq(users.id, fixture.userId));
    await getHarness()
      .db.update(users)
      .set({ name: "李小红", username: "account-B" })
      .where(eq(users.id, fixture.secondUserId));
    const [head, secondHolder, ended, outsideTarget] = await getHarness()
      .db.insert(organizationResponsibilityAssignments)
      .values([
        assignmentSeed(fixture, AssignmentType.Head),
        assignmentSeed(fixture, AssignmentType.Supervising, { employmentId: fixture.secondEmploymentId }),
        assignmentSeed(fixture, AssignmentType.Supervising, {
          status: AssignmentStatus.Disable,
          endTime: new Date(fixture.now.getTime() + 1_000),
        }),
        assignmentSeed(fixture, AssignmentType.Supervising, { targetOrganizationId: outsideRoot.id }),
      ])
      .returning({ id: organizationResponsibilityAssignments.id });
    const service = assignmentReads(await authorizeBothEndpoints(fixture));

    const first = await service.searchAssignments({ userText: "小明", lifecycle: "all", pageNum: 1, pageSize: 1 });
    expect(first.total).toBe(2);
    expect(first.items.map((item) => item.id)).toEqual([ended!.id]);
    const second = await service.searchAssignments({
      userText: "ACCOUNT_A%",
      lifecycle: "all",
      pageNum: 2,
      pageSize: 1,
    });
    expect(second.total).toBe(2);
    expect(second.items.map((item) => item.id)).toEqual([head!.id]);
    const cursor = await service.searchAssignments({ userText: "王小", lifecycle: "all", limit: 1 });
    expect(cursor.items.map((item) => item.id)).toEqual([ended!.id]);
    expect(cursor.nextCursor).toBe(String(ended!.id));
    const cursorNext = await service.searchAssignments({
      userText: "王小",
      lifecycle: "all",
      limit: 1,
      cursor: cursor.nextCursor!,
    });
    expect(cursorNext.items.map((item) => item.id)).toEqual([head!.id]);
    const combined = await service.searchAssignments({
      userText: "account-b",
      targetOrganizationCode: "TARGET",
      employmentId: fixture.secondEmploymentId,
      typeCode: AssignmentType.Supervising,
      lifecycle: "open",
      pageNum: 1,
      pageSize: 20,
    });
    expect(combined.total).toBe(1);
    expect(combined.items.map((item) => item.id)).toEqual([secondHolder!.id]);
    for (const userText of ["不存在的用户", "account-X%", "account_A_"]) {
      expect(await service.searchAssignments({ userText, lifecycle: "all", pageNum: 1, pageSize: 20 })).toEqual({
        items: [],
        total: 0,
        nextCursor: null,
      });
    }
    const full = await assignmentReads().searchAssignments({
      userText: "小明",
      lifecycle: "all",
      limit: 20,
      pageNum: 1,
      pageSize: 20,
    });
    expect(full.total).toBe(3);
    expect(full.items.map((item) => item.id)).toEqual([outsideTarget!.id, ended!.id, head!.id]);
  });

  test("searches globally by target, Employment, Type, lifecycle, and cursor", async () => {
    const fixture = await seedScenario();
    const [head, paused, ended] = await getHarness()
      .db.insert(organizationResponsibilityAssignments)
      .values([
        assignmentSeed(fixture, AssignmentType.Head),
        assignmentSeed(fixture, AssignmentType.Supervising, {
          employmentId: fixture.secondEmploymentId,
          status: AssignmentStatus.Pause,
        }),
        assignmentSeed(fixture, AssignmentType.Supervising, {
          status: AssignmentStatus.Disable,
          endTime: new Date("2026-08-20T01:00:00.000Z"),
        }),
      ])
      .returning({ id: organizationResponsibilityAssignments.id });
    const service = assignmentReads();

    expect(await service.detailAssignment({ id: ended!.id })).toMatchObject({
      id: ended!.id,
      status: AssignmentStatus.Disable,
      targetOrganization: { orgCode: "TARGET" },
    });

    const open = await service.searchAssignments({ lifecycle: "open" });
    expect(open.items.map((item) => item.id)).toEqual([paused!.id, head!.id]);
    expect(open.items.map((item) => item.status)).toEqual([AssignmentStatus.Pause, AssignmentStatus.Enable]);

    const endedPage = await service.searchAssignments({ lifecycle: "ended", limit: 1 });
    expect(endedPage.items.map((item) => item.id)).toEqual([ended!.id]);
    expect(endedPage.nextCursor).toBeNull();

    const holderHistory = await service.searchAssignments({ employmentId: fixture.employmentId, lifecycle: "all" });
    expect(holderHistory.items.map((item) => item.id)).toEqual([ended!.id, head!.id]);

    const supervising = await service.searchAssignments({
      targetOrganizationCode: "TARGET",
      typeCode: AssignmentType.Supervising,
      lifecycle: "all",
      limit: 1,
    });
    expect(supervising.items.map((item) => item.id)).toEqual([ended!.id]);
    expect(supervising.nextCursor).toBe(String(ended!.id));
    const next = await service.searchAssignments({
      targetOrganizationCode: "TARGET",
      typeCode: AssignmentType.Supervising,
      lifecycle: "all",
      cursor: supervising.nextCursor!,
      limit: 1,
    });
    expect(next.items.map((item) => item.id)).toEqual([paused!.id]);
    expect(next.nextCursor).toBeNull();
  });

  test("filters scoped HR reads by both endpoints before pagination and current-scope detail", async () => {
    const fixture = await seedScenario();
    const outsideRoot = await seedOrganization(getHarness().db, { orgCode: "OUTSIDE_ROOT" });
    const outsideHolder = await seedUser(getHarness().db, {
      username: "outside-holder",
      name: "Outside Holder",
      userType: UserType.Formal,
    });
    const outsidePosition = await seedPosition(getHarness().db, {
      posCode: "OUTSIDE",
      posName: "Outside Position",
      status: PositionStatus.Enable,
    });
    const outsideEmployment = await seedEmployment(getHarness().db, {
      userId: outsideHolder.id,
      orgId: outsideRoot.id,
      posId: outsidePosition.id,
      status: EmploymentStatus.Enable,
      startTime: "2026-08-20",
    });
    const [visibleCrossRoot, holderOnly, targetOnly, visibleHead, outside, ended] = await getHarness()
      .db.insert(organizationResponsibilityAssignments)
      .values([
        assignmentSeed(fixture, AssignmentType.Supervising),
        assignmentSeed(fixture, AssignmentType.Supervising, { targetOrganizationId: outsideRoot.id }),
        assignmentSeed(fixture, AssignmentType.Supervising, { employmentId: outsideEmployment.id }),
        assignmentSeed(fixture, AssignmentType.Head),
        assignmentSeed(fixture, AssignmentType.Supervising, {
          employmentId: outsideEmployment.id,
          targetOrganizationId: outsideRoot.id,
        }),
        assignmentSeed(fixture, AssignmentType.Supervising, {
          status: AssignmentStatus.Disable,
          endTime: new Date("2026-08-20T01:00:00.000Z"),
        }),
      ])
      .returning({ id: organizationResponsibilityAssignments.id });
    const service = assignmentReads(await authorizeBothEndpoints(fixture));

    const firstPage = await service.searchAssignments({ lifecycle: "open", limit: 1 });
    expect(firstPage.items.map((item) => item.id)).toEqual([visibleHead!.id]);
    expect(firstPage.items[0]!.allowedActions).toEqual({
      pause: { allowed: true, reason: null },
      resume: { allowed: false, reason: "RESOURCE_STATE_NOT_ACTIONABLE" },
      end: { allowed: true, reason: null },
    });
    expect(firstPage.nextCursor).toBe(String(visibleHead!.id));

    const secondPage = await service.searchAssignments({ lifecycle: "open", cursor: firstPage.nextCursor!, limit: 1 });
    expect(secondPage.items.map((item) => item.id)).toEqual([visibleCrossRoot!.id]);
    expect(secondPage.nextCursor).toBeNull();

    const numberedPage = await service.searchAssignments({ lifecycle: "open", pageNum: 2, pageSize: 1 });
    expect(numberedPage.total).toBe(2);
    expect(numberedPage.items.map((item) => item.id)).toEqual([visibleCrossRoot!.id]);
    expect(await service.searchAssignments({ lifecycle: "open", pageNum: 3, pageSize: 1 })).toEqual({
      items: [],
      total: 2,
      nextCursor: null,
    });
    const filteredPage = await service.searchAssignments({
      targetOrganizationCode: "TARGET",
      employmentId: fixture.employmentId,
      typeCode: AssignmentType.Head,
      lifecycle: "all",
      pageNum: 1,
      pageSize: 10,
    });
    expect(filteredPage.total).toBe(1);
    expect(filteredPage.items.map((item) => item.id)).toEqual([visibleHead!.id]);

    const targetList = await service.listAssignments({ orgCode: "TARGET", lifecycle: "open" });
    expect(targetList.items.map((item) => item.id)).toEqual([visibleHead!.id, visibleCrossRoot!.id]);
    const narrowed = await service.searchAssignments({
      targetOrganizationCode: "TARGET",
      employmentId: fixture.employmentId,
      typeCode: AssignmentType.Head,
      lifecycle: "all",
    });
    expect(narrowed.items.map((item) => item.id)).toEqual([visibleHead!.id]);

    const outOfScopeTarget = await service.listAssignments({ orgCode: "HOLDER_ROOT", lifecycle: "all" });
    expect(outOfScopeTarget.items).toEqual([]);
    const outOfScopeEmployment = await service.searchAssignments({
      employmentId: outsideEmployment.id,
      lifecycle: "all",
    });
    expect(outOfScopeEmployment.items).toEqual([]);

    const endedPage = await service.searchAssignments({ lifecycle: "ended" });
    expect(endedPage.items.map((item) => item.id)).toEqual([ended!.id]);
    const visibleDetail = await service.detailAssignment({ id: ended!.id });
    expect(visibleDetail.id).toBe(ended!.id);

    const orphanTarget = await seedOrganization(getHarness().db, {
      orgCode: "ORPHAN_TARGET",
      orgName: "Orphan Target",
    });
    await getHarness()
      .db.insert(organizationResponsibilityAssignments)
      .values(
        assignmentSeed(fixture, AssignmentType.Supervising, {
          employmentId: outsideEmployment.id,
          targetOrganizationId: orphanTarget.id,
        }),
      );
    await getHarness().db.delete(organizations).where(eq(organizations.id, orphanTarget.id));
    const visibleTargetDespiteHiddenOrphan = await service.listAssignments({ orgCode: "TARGET", lifecycle: "open" });
    expect(visibleTargetDespiteHiddenOrphan.items.map((item) => item.id)).toEqual([
      visibleHead!.id,
      visibleCrossRoot!.id,
    ]);

    for (const hiddenId of [holderOnly!.id, targetOnly!.id, outside!.id]) {
      expect(await captureRejection(service.detailAssignment({ id: hiddenId }))).toBeInstanceOf(
        OrganizationResponsibilityAssignmentNotFoundError,
      );
    }

    const reducedAuthorization = await createHrOrganizationResponsibilityAuthorization([fixture.holderOrganizationId]);
    const reduced = assignmentReads(reducedAuthorization);
    const afterScopeLoss = await reduced.searchAssignments({ lifecycle: "all", limit: 20 });
    expect(afterScopeLoss.items).toEqual([]);
    expect(await captureRejection(reduced.detailAssignment({ id: ended!.id }))).toBeInstanceOf(
      OrganizationResponsibilityAssignmentNotFoundError,
    );
  });

  test("reads Ended target history after formal End and legal target deletion", async () => {
    const { fixture, producer, assignmentId } = await createHeadScenario();
    const endedAt = new Date(fixture.now.getTime() + 1_000);
    await createLifecycleUseCase(endedAt, producer).execute({ id: assignmentId, command: "end" });
    const organizationService = createHistoryParentCommands(fixture, endedAt, producer).organization;
    await organizationService.updateOrganization("TARGET", { orgName: "Renamed Target" });
    expect(await organizationService.deleteOrganization("TARGET")).toEqual({ changed: true, result: null });
    const service = assignmentReads();
    const detail = await service.detailAssignment({ id: assignmentId });
    expect(OrganizationResponsibilityAssignmentViewSchema.parse(detail)).toEqual(detail);
    expect(detail).toMatchObject({
      id: assignmentId,
      status: AssignmentStatus.Disable,
      endTime: endedAt.toISOString(),
      targetOrganization: { orgName: "Renamed Target", isDelete: true },
      allowedActions: { pause: { allowed: false }, resume: { allowed: false }, end: { allowed: false } },
    });
    for (const lifecycle of ["ended", "all"] as const) {
      const targetPage = await service.listAssignments({ orgCode: "TARGET", lifecycle });
      const globalPage = await service.searchAssignments({ lifecycle, pageNum: 1, pageSize: 1 });
      expect(targetPage.items).toEqual([detail]);
      expect(globalPage).toMatchObject({ items: [detail], total: 1, nextCursor: null });
    }
  });

  for (const deletedRelation of ["user", "position", "organization"] as const) {
    test(`reads Ended history after formal Employment End and legal holder ${deletedRelation} deletion`, async () => {
      const { fixture, producer, assignmentId } = await createHeadScenario();
      const second = await createUseCase(fixture.now, producer).execute(
        assignmentInput(fixture.secondEmploymentId, AssignmentType.Supervising),
      );
      const endedAt = new Date(fixture.now.getTime() + 1_000);
      const commands = createHistoryParentCommands(fixture, endedAt, producer);
      await commands.endEmployment.execute({ employmentId: fixture.employmentId });
      await commands.endEmployment.execute({ employmentId: fixture.secondEmploymentId });
      const deletion =
        deletedRelation === "user"
          ? await commands.user.deleteUser("holder")
          : deletedRelation === "position"
            ? await commands.position.deletePosition("POSITION")
            : await commands.organization.deleteOrganization("HOLDER");
      expect(deletion).toEqual({ changed: true, result: null });
      const service = assignmentReads();
      const detail = await service.detailAssignment({ id: assignmentId });
      expect(detail).toMatchObject({
        status: AssignmentStatus.Disable,
        endTime: endedAt.toISOString(),
        holder: {
          user: { name: "Holder", isDelete: deletedRelation === "user" },
          position: { posName: "Position", isDelete: deletedRelation === "position" },
          organization: { orgName: "Holder Organization", isDelete: deletedRelation === "organization" },
        },
        allowedActions: { pause: { allowed: false }, resume: { allowed: false }, end: { allowed: false } },
      });
      if (deletedRelation !== "organization") {
        const scopedService = responsibilityReads();
        for (const organizationIds of [
          [fixture.holderOrganizationId, fixture.targetOrganizationId],
          [fixture.holderOrganizationId],
          [fixture.targetOrganizationId],
          [fixture.holderRootOrganizationId],
        ]) {
          const authorization = await createHrOrganizationResponsibilityAuthorization(organizationIds);
          const page = await scopedService.searchAssignments(
            { lifecycle: "ended", pageNum: 1, pageSize: 10, limit: 20 },
            authorization,
          );
          if (organizationIds.length === 2) {
            expect(page.items.map((item) => item.id)).toEqual([second.result.id, assignmentId]);
            expect(await scopedService.detailAssignment({ id: assignmentId }, authorization)).toEqual(detail);
          } else {
            expect(page).toEqual({ items: [], total: 0, nextCursor: null });
            expect(
              await captureRejection(scopedService.detailAssignment({ id: assignmentId }, authorization)),
            ).toBeInstanceOf(OrganizationResponsibilityAssignmentNotFoundError);
          }
        }
      }
      const secondDetail = await service.detailAssignment({ id: second.result.id });
      for (const lifecycle of ["ended", "all"] as const) {
        const targetPage = await service.listAssignments({ orgCode: "TARGET", lifecycle });
        expect(targetPage.items).toEqual([secondDetail, detail]);
        const firstPage = await service.searchAssignments({ lifecycle, pageNum: 1, pageSize: 1 });
        const secondPage = await service.searchAssignments({ lifecycle, pageNum: 2, pageSize: 1 });
        expect(firstPage).toEqual({ items: [secondDetail], total: 2, nextCursor: null });
        expect(secondPage).toEqual({ items: [detail], total: 2, nextCursor: null });
      }
      if (deletedRelation === "organization") {
        await commands.organization.deleteOrganization("HOLDER_ROOT");
        const ancestorHistory = await service.detailAssignment({ id: assignmentId });
        expect(ancestorHistory.holder.organization.fullPath).toEqual([
          {
            id: fixture.holderRootOrganizationId,
            orgCode: "HOLDER_ROOT",
            orgName: "Holder Root Organization",
            isDelete: true,
          },
          { id: fixture.holderOrganizationId, orgCode: "HOLDER", orgName: "Holder Organization", isDelete: true },
        ]);
      }
    });
  }

  for (const deletedEndpoint of ["holder", "target"] as const) {
    test(`conceals Ended history from current HR scope after legal ${deletedEndpoint} Organization deletion`, async () => {
      const fixture = await seedScenario({ sameRoot: true });
      const producer = mockRebuildQueue();
      const db = getHarness().db;
      const actor = await seedHrActor(db, [fixture.holderRootOrganizationId]);
      const policy = createTestAdminPolicy(db);
      const getAuthorization = () => policy.getOrganizationResponsibilityAuthorization(actor);
      const service = responsibilityReads();
      const created = await createHeadAssignment(fixture, producer);
      const commands = createHistoryParentCommands(fixture, new Date(fixture.now.getTime() + 1_000), producer);
      await commands.endEmployment.execute({ employmentId: fixture.employmentId });
      await commands.endEmployment.execute({ employmentId: fixture.secondEmploymentId });
      const before = await service.detailAssignment({ id: created.result.id }, await getAuthorization());
      expect(before.status).toBe(AssignmentStatus.Disable);
      await commands.organization.deleteOrganization(deletedEndpoint === "holder" ? "HOLDER" : "TARGET");
      const currentAuthorization = await getAuthorization();
      const page = await service.searchAssignments(
        { lifecycle: "all", pageNum: 1, pageSize: 20, limit: 20 },
        currentAuthorization,
      );
      const targetPage = await service.listAssignments(
        { orgCode: "TARGET", lifecycle: "ended", limit: 20 },
        currentAuthorization,
      );
      const failure = await captureRejection(service.detailAssignment({ id: created.result.id }, currentAuthorization));
      expect(page).toEqual({ items: [], total: 0, nextCursor: null });
      expect(targetPage.items).toEqual([]);
      expect(failure).toBeInstanceOf(OrganizationResponsibilityAssignmentNotFoundError);
      const fullDetail = await service.detailAssignment(
        { id: created.result.id },
        testFullOrganizationResponsibilityAuthorization,
      );
      expect(fullDetail.id).toBe(created.result.id);
    });
  }

  test("Open Assignment list and detail fail closed when a selected relation is deleted or damaged", async () => {
    const { db } = getHarness();
    const fixture = await seedScenario();
    const producer = mockRebuildQueue();
    const {
      result: { id },
    } = await createHeadAssignment(fixture, producer);
    const deletedOrganization = (tx: DbClient, orgId: number) =>
      tx.update(organizations).set({ isDelete: true }).where(eq(organizations.id, orgId));
    const damagedPath = (tx: DbClient, ancestorId: number, descendantId: number) =>
      tx
        .delete(organizationClosures)
        .where(
          and(eq(organizationClosures.ancestorId, ancestorId), eq(organizationClosures.descendantId, descendantId)),
        );
    const deletedRelations = [
      ["User", (tx: DbClient) => tx.update(users).set({ isDelete: true }).where(eq(users.id, fixture.userId))],
      [
        "Position",
        (tx: DbClient) => tx.update(positions).set({ isDelete: true }).where(eq(positions.posCode, "POSITION")),
      ],
      ["holder Organization", (tx: DbClient) => deletedOrganization(tx, fixture.holderOrganizationId)],
      ["holder Organization path", (tx: DbClient) => deletedOrganization(tx, fixture.holderRootOrganizationId)],
      ["target Organization", (tx: DbClient) => deletedOrganization(tx, fixture.targetOrganizationId)],
    ] as const;
    for (const [relation, corrupt] of deletedRelations) {
      await runInRollback(db, async (tx) => {
        await corrupt(tx);
        await expectAssignmentReadsToFailClosed(assignmentReads(undefined, tx), id, `has no valid ${relation}`);
      });
    }

    for (const [relation, ancestorId, descendantId] of [
      ["holder", fixture.holderRootOrganizationId, fixture.holderOrganizationId],
      ["target", fixture.targetOrganizationId, fixture.targetOrganizationId],
    ] as const) {
      await runInRollback(db, async (tx) => {
        await damagedPath(tx, ancestorId, descendantId);
        await expectAssignmentReadsToFailClosed(
          assignmentReads(undefined, tx),
          id,
          `has no valid ${relation} Organization path`,
        );
      });
    }

    await createLifecycleUseCase(fixture.now, producer).execute({ id, command: "pause" });
    for (const [relation, corrupt] of deletedRelations) {
      await runInRollback(db, async (tx) => {
        await corrupt(tx);
        await expectAssignmentReadsToFailClosed(assignmentReads(undefined, tx), id, `has no valid ${relation}`);
      });
    }
  });

  test("isolates a missing target Organization to reads that select the Assignment", async () => {
    const fixture = await seedScenario();
    const producer = mockRebuildQueue();
    const create = createUseCase(fixture.now, producer);
    const orphan = await create.execute(assignmentInput(fixture.employmentId, AssignmentType.Head));
    const healthy = await create.execute(assignmentInput(fixture.employmentId, AssignmentType.Head, "HOLDER"));
    await getHarness().db.delete(organizations).where(eq(organizations.id, fixture.targetOrganizationId));
    const service = responsibilityReads();
    const full = testFullOrganizationResponsibilityAuthorization;

    const missingTarget = await service.listAssignments({ orgCode: "TARGET", limit: 20 }, full);
    const page = await service.listAssignments({ orgCode: "HOLDER", limit: 20 }, full);
    const detail = await service.detailAssignment({ orgCode: "HOLDER", id: healthy.result.id }, full);
    expect(missingTarget).toEqual({ items: [], nextCursor: null });
    expect(page.items.map((item) => item.id)).toEqual([healthy.result.id]);
    expect(detail.id).toBe(healthy.result.id);

    for (const read of [
      () => service.searchAssignments({ limit: 20 }, full),
      () => service.detailAssignment({ id: orphan.result.id }, full),
      () => service.detailAssignment({ orgCode: "TARGET", id: orphan.result.id }, full),
    ]) {
      expect(await captureRejection(read())).toMatchObject({
        message: expect.stringContaining(`assignment ${orphan.result.id} has no valid target Organization`),
      });
    }
    const hr = await authorizeBothEndpoints(fixture);
    expect(await captureRejection(service.detailAssignment({ id: orphan.result.id }, hr))).toBeInstanceOf(
      OrganizationResponsibilityAssignmentNotFoundError,
    );
  });

  test("validates the selected page including the cursor lookahead row", async () => {
    const fixture = await seedScenario();
    const create = createUseCase(fixture.now, mockRebuildQueue());
    const damaged = await create.execute(assignmentInput(fixture.secondEmploymentId, AssignmentType.Supervising));
    const healthy = await create.execute(assignmentInput(fixture.employmentId, AssignmentType.Head));
    await getHarness()
      .db.update(employments)
      .set({ status: EmploymentStatus.Pending })
      .where(eq(employments.id, fixture.secondEmploymentId));
    const service = assignmentReads();

    const numberedPage = await service.listAssignments({ orgCode: "TARGET", limit: 1, pageNum: 1, pageSize: 1 });
    const detail = await service.detailAssignment({ id: healthy.result.id });
    expect(numberedPage).toEqual({ items: [detail], total: 2, nextCursor: null });

    expect(await captureRejection(service.listAssignments({ orgCode: "TARGET", limit: 1 }))).toMatchObject({
      message: expect.stringContaining(`assignment ${damaged.result.id} parent lifecycle is invalid`),
    });
  });

  test("fails stable-ID detail closed when an Ended Assignment target reference is missing", async () => {
    const { fixture, assignmentId } = await createHeadScenario();
    await getHarness()
      .db.update(organizationResponsibilityAssignments)
      .set({
        status: AssignmentStatus.Disable,
        endTime: new Date(fixture.now.getTime() + 1_000),
      })
      .where(eq(organizationResponsibilityAssignments.id, assignmentId));
    await getHarness().db.delete(organizations).where(eq(organizations.id, fixture.targetOrganizationId));
    const service = assignmentReads();

    const caught = await captureRejection(service.detailAssignment({ orgCode: "TARGET", id: assignmentId }));
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("has no valid target Organization");
  });

  test("fails list and detail closed when an Open Assignment drifts from parent lifecycle", async () => {
    const { fixture, assignmentId } = await createHeadScenario();
    const service = assignmentReads();

    await getHarness()
      .db.update(employments)
      .set({ status: EmploymentStatus.Pending })
      .where(eq(employments.id, fixture.employmentId));
    await expectAssignmentReadsToFailClosed(service, assignmentId, "parent lifecycle is invalid");

    await getHarness()
      .db.update(employments)
      .set({ status: EmploymentStatus.Enable })
      .where(eq(employments.id, fixture.employmentId));
    await getHarness()
      .db.update(organizations)
      .set({ status: OrganizationStatus.Pause })
      .where(eq(organizations.id, fixture.targetOrganizationId));
    await expectAssignmentReadsToFailClosed(service, assignmentId, "parent lifecycle is invalid");
  });

  for (const scope of ["full", "hr"] as const) {
    for (const typeCode of [AssignmentType.Head, AssignmentType.Supervising]) {
      test(`${scope} concurrent ${typeCode} inserts arbitrate through real Drizzle constraints with safe errors`, async () => {
        const fixture = await seedScenario();
        const producer = mockRebuildQueue();
        const bothPrechecked = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        let entrants = 0;
        const beforeInsert = async () => {
          entrants += 1;
          if (entrants === 2) bothPrechecked.resolve();
          await release.promise;
        };
        const command = createRawUseCase(fixture.now, producer, mock(), beforeInsert);
        const authorization =
          scope === "full"
            ? testFullOrganizationResponsibilityAuthorization
            : await createHrOrganizationResponsibilityAuthorization([
                fixture.holderOrganizationId,
                fixture.targetOrganizationId,
              ]);
        const first = command.execute(
          { employmentId: fixture.employmentId, targetOrganizationCode: "TARGET", typeCode },
          { authorization },
        );
        const second = command.execute(
          {
            employmentId: typeCode === AssignmentType.Head ? fixture.secondEmploymentId : fixture.employmentId,
            targetOrganizationCode: "TARGET",
            typeCode,
          },
          { authorization },
        );
        const resultsPending = Promise.allSettled([first, second]);
        try {
          await waitForGateOrOperationFailure(
            bothPrechecked.promise,
            resultsPending,
            "both creates did not finish ordinary prechecks",
          );
          await getHarness().sql.begin(async (tx) => {
            await tx`select id from employment where id in (${fixture.employmentId}, ${fixture.secondEmploymentId}) for update nowait`;
            await tx`select id from organization where id = ${fixture.targetOrganizationId} for update nowait`;
          });
        } finally {
          release.resolve();
          await resultsPending;
        }
        const results = await resultsPending;
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
        const rejection = results.find((result) => result.status === "rejected");
        expect(rejection?.status).toBe("rejected");
        if (rejection?.status !== "rejected") throw new Error("expected unique constraint loser");
        expect(rejection.reason).toBeInstanceOf(
          typeCode === AssignmentType.Supervising
            ? OrganizationResponsibilityAssignmentDuplicateOpenError
            : scope === "hr"
              ? OrganizationResponsibilityAssignmentUnmanageableConflictError
              : OrganizationResponsibilityAssignmentCardinalityConflictError,
        );
        expect(rejection.reason).toMatchObject({ httpStatus: 409 });
        expect(JSON.stringify(rejection.reason)).not.toContain("constraint");
        const assignments = await assignmentRows();
        const audits = await auditRows();
        const dirty = await dirtyRows();
        expect(assignments).toHaveLength(1);
        expect(audits).toHaveLength(1);
        expect(audits[0]).toMatchObject({ targetId: assignments[0]!.id, details: { changed: true } });
        expect(dirty).toHaveLength(1);
        expect(dirty[0]!.version).toBe("1");
        expect(producer).toHaveBeenCalledTimes(1);
      });
    }
  }
});

async function expectAssignmentReadsToFailClosed(
  service: ReturnType<typeof assignmentReads>,
  assignmentId: number,
  expectedMessage: string,
) {
  for (const read of [
    () => service.listAssignments({ orgCode: "TARGET" }),
    () => service.detailAssignment({ orgCode: "TARGET", id: assignmentId }),
  ]) {
    const caught = await captureRejection(read());
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain(expectedMessage);
  }
}

async function waitForGateOrOperationFailure<T>(gate: Promise<void>, operation: Promise<T>, timeoutMessage: string) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      gate,
      operation.then(
        () => {
          throw new Error("operation completed before reaching its test gate");
        },
        (error: unknown) => {
          throw error;
        },
      ),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(timeoutMessage)), 5_000);
      }),
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

function createUnitOfWork(
  now: Date,
  enqueueRebuildJobs: Parameters<typeof createUserDocumentSourceConsumer>[1],
  warn = mock(() => undefined),
) {
  const options = { sourceDb: getHarness().db, clock: { nowDate: () => now }, enqueueRebuildJobs, warn };
  return {
    ...createDocumentCommandUnitOfWork(options),
    source: createTestSourceCommandDependencies(options),
  };
}

type UnitOfWorkPorts<Uow> = Uow extends UnitOfWorkPort<infer Ports> ? Ports : never;

type TxOverrides = (tx: TransactionContext<AdminApiTxPorts>) => Partial<AdminApiTxPorts>;

function directoryCommands(
  now: Date,
  uow: ReturnType<typeof createUnitOfWork>,
  {
    subjectIdentifier,
    revoke = async () => {},
    overrides = () => ({}),
  }: {
    subjectIdentifier?: string;
    revoke?: () => Promise<void>;
    overrides?: TxOverrides;
  } = {},
) {
  return createAdminApiUseCases({
    source: uow.source,
    clock: { nowDate: () => now },
    unitOfWork: mapUnitOfWork(uow, (tx) => ({ ...tx, ...overrides(tx) })),
    userReader: createAdminApiRepositories(getHarness().db).user,
    subjectAccessLifecycle: createPostgresSubjectAccessLifecycle(subjectIdentifier, now),
    sessionRevocation: { prepareUserSessionRevocation: async () => ({ revoke }) },
  });
}

function availabilityCommand(
  uow: ReturnType<typeof createUnitOfWork>,
  bind?: typeof bindChangeEmploymentAvailabilityParticipants,
) {
  return createChangeEmploymentAvailabilityUseCase(uow.source, bind);
}

function assignmentLifecycleCommand(
  uow: ReturnType<typeof createUnitOfWork>,
  bind?: typeof bindManageOrganizationResponsibilityAssignmentLifecycleParticipants,
) {
  return createManageOrganizationResponsibilityAssignmentLifecycleUseCase(uow.source, bind);
}

function createOrganizationCommand(
  uow: ReturnType<typeof createUnitOfWork>,
  overrides: (
    tx: TransactionContext<AdminApiTxPorts>,
  ) => Partial<UnitOfWorkPorts<Parameters<typeof createOrganizationService>[0]["uow"]>> = () => ({}),
) {
  const repositories = createAdminApiRepositories(getHarness().db);
  return createOrganizationService({
    organizationRepository: repositories.organization,
    customAttributeDefinitions: repositories.customAttribute,
    responsibilityReader: repositories.organizationResponsibility,

    uow: mapUnitOfWork(uow, (tx) => ({
      organizationRepository: tx.repositories.organization,
      customAttributeDefinitions: tx.repositories.customAttribute,
      auditService: tx.auditService,
      responsibilityParentLifecycle: tx.responsibilityParentLifecycle,
      userDocumentInvalidation: tx.userDocumentInvalidation,
      organizationDocumentInvalidation: tx.organizationDocumentInvalidation,
      ...overrides(tx),
    })),
  });
}

function resignCommand(
  now: Date,
  producer: Parameters<typeof createUserDocumentSourceConsumer>[1],
  subjectIdentifier: string,
  revoke: () => Promise<void>,
  overrides?: TxOverrides,
) {
  return directoryCommands(now, createUnitOfWork(now, producer), { subjectIdentifier, revoke, overrides }).employment
    .resignUser;
}

function mockRebuildQueue() {
  return mock(async () => ({ enqueued: 1, jobIds: ["job-1"] }));
}

function createHeadAssignment(
  fixture: AssignmentScenario,
  producer: Parameters<typeof createUserDocumentSourceConsumer>[1],
) {
  return createUseCase(fixture.now, producer).execute(assignmentInput(fixture.employmentId, AssignmentType.Head));
}

async function createHeadScenario() {
  const fixture = await seedScenario();
  const producer = mockRebuildQueue();
  const {
    result: { id: assignmentId },
  } = await createHeadAssignment(fixture, producer);
  return { fixture, producer, assignmentId };
}

function responsibilityReads(db: DbClient = getHarness().db) {
  return createOrganizationResponsibilityService({
    repository: createAdminApiRepositories(db).organizationResponsibility,
  });
}

function assignmentReads(
  authorization: AdminOrganizationResponsibilityAuthorization = testFullOrganizationResponsibilityAuthorization,
  db?: DbClient,
) {
  const service = responsibilityReads(db);
  return {
    listAssignments: (input: Omit<Parameters<typeof service.listAssignments>[0], "limit"> & { limit?: number }) =>
      service.listAssignments({ limit: 20, ...input }, authorization),
    searchAssignments: (input: Omit<Parameters<typeof service.searchAssignments>[0], "limit"> & { limit?: number }) =>
      service.searchAssignments({ limit: 20, ...input }, authorization),
    detailAssignment: (input: Parameters<typeof service.detailAssignment>[0]) =>
      service.detailAssignment(input, authorization),
  };
}

async function createHrOrganizationResponsibilityAuthorization(organizationIds: readonly number[]) {
  const db = getHarness().db;
  const roots = organizationIds.length ? organizationIds : [(await seedOrganization(db)).id];
  return await createTestAdminPolicy(db).getOrganizationResponsibilityAuthorization(await seedHrActor(db, roots));
}

function createUseCase(
  now: Date,
  enqueueRebuildJobs: Parameters<typeof createUserDocumentSourceConsumer>[1],
  warn = mock(() => undefined),
) {
  return withTestFullOrganizationResponsibilityAuthorization(createRawUseCase(now, enqueueRebuildJobs, warn));
}

function createRawUseCase(
  now: Date,
  enqueueRebuildJobs: Parameters<typeof createUserDocumentSourceConsumer>[1],
  warn = mock(() => undefined),
  beforeInsert?: () => Promise<void>,
) {
  const unitOfWork = createUnitOfWork(now, enqueueRebuildJobs, warn);
  return createCreateOrganizationResponsibilityAssignmentUseCase(unitOfWork.source, (tx) => {
    const participants = bindCreateOrganizationResponsibilityAssignmentParticipants(tx);
    return {
      ...participants,
      assignmentStore: {
        ...participants.assignmentStore,
        async createAssignmentRecord(input, readScope) {
          await beforeInsert?.();
          return await participants.assignmentStore.createAssignmentRecord(input, readScope);
        },
      },
    };
  });
}

function createLifecycleUseCase(
  now: Date,
  enqueueRebuildJobs: Parameters<typeof createUserDocumentSourceConsumer>[1],
  warn = mock(() => undefined),
) {
  return withTestFullOrganizationResponsibilityAuthorization(createRawLifecycleUseCase(now, enqueueRebuildJobs, warn));
}

function createRawLifecycleUseCase(
  now: Date,
  enqueueRebuildJobs: Parameters<typeof createUserDocumentSourceConsumer>[1],
  warn = mock(() => undefined),
) {
  const unitOfWork = createUnitOfWork(now, enqueueRebuildJobs, warn);
  return assignmentLifecycleCommand(unitOfWork);
}

function createEmploymentAvailabilityUseCase(
  now: Date,
  enqueueRebuildJobs: Parameters<typeof createUserDocumentSourceConsumer>[1],
) {
  const unitOfWork = createUnitOfWork(now, enqueueRebuildJobs);
  return availabilityCommand(unitOfWork);
}

function createPostgresSubjectAccessLifecycle(subjectIdentifier: string | undefined, now: Date) {
  const random = { uuid: randomUUID };
  const barrier = createSubjectAccessBarrier({
    clock: { nowDate: () => now },
    random,
    store: createInMemorySubjectAccessStore(
      subjectIdentifier
        ? [
            {
              version: 1,
              subjectIdentifier,
              state: "enabled",
              transitionId: "20000000-0000-4000-8000-000000000001",
              updatedAt: now.toISOString(),
            },
          ]
        : [],
    ),
  });
  return createSubjectAccessLifecycle({
    barrier,
    logger: { warn: mock() },
    random,
    transitionIntent: createSubjectAccessTransitionRepository(getHarness().db),
  });
}

async function createHolderRootUserAuthorization(fixture: { holderRootOrganizationId: number }) {
  const db = getHarness().db;
  return await createTestAdminPolicy(db).getUserAuthorization(
    await seedHrActor(db, [fixture.holderRootOrganizationId]),
  );
}

type AssignmentScenario = Awaited<ReturnType<typeof seedScenario>>;

function authorizeBothEndpoints(fixture: AssignmentScenario) {
  return createHrOrganizationResponsibilityAuthorization([fixture.holderOrganizationId, fixture.targetOrganizationId]);
}

async function seedScenario({ sameRoot = false } = {}) {
  const { db } = getHarness();
  const now = new Date("2026-08-20T00:00:00.000Z");
  const [user, position, holderTree] = await Promise.all([
    seedUser(db, { username: "holder", name: "Holder", userType: UserType.Formal }),
    seedPosition(db, { posCode: "POSITION", posName: "Position", status: PositionStatus.Enable }),
    seedOrgTree(db, {
      orgCode: "HOLDER_ROOT",
      orgName: "Holder Root Organization",
      children: [{ orgCode: "HOLDER", orgName: "Holder Organization" }],
    }),
  ]);
  const [secondUser, secondPosition, target] = await Promise.all([
    seedUser(db, { username: "second-holder", name: "Second Holder", userType: UserType.Formal }),
    seedPosition(db, { posCode: "SECOND", posName: "Second Position", status: PositionStatus.Enable }),
    seedOrganization(db, {
      orgCode: "TARGET",
      orgName: "Target Organization",
      parentId: sameRoot ? holderTree.organization.id : undefined,
    }),
  ]);
  const holder = holderTree.children[0]!.organization;
  const tenure = { orgId: holder.id, status: EmploymentStatus.Enable, startTime: "2026-08-19" };
  const employment = await seedEmployment(db, { ...tenure, userId: user.id, posId: position.id });
  const secondEmployment = await seedEmployment(db, { ...tenure, userId: secondUser.id, posId: secondPosition.id });
  return {
    now,
    userId: user.id,
    subjectIdentifier: user.subjectIdentifier,
    secondUserId: secondUser.id,
    employmentId: employment.id,
    secondEmploymentId: secondEmployment.id,
    holderRootOrganizationId: holderTree.organization.id,
    holderOrganizationId: holder.id,
    targetOrganizationId: target.id,
  };
}

function createHistoryParentCommands(
  fixture: { subjectIdentifier: string },
  now: Date,
  producer: Parameters<typeof createUserDocumentSourceConsumer>[1],
) {
  const repositories = createAdminApiRepositories(getHarness().db);
  const uow = createUnitOfWork(now, producer);
  return {
    endEmployment: directoryCommands(now, uow).employment.endEmployment,
    organization: createOrganizationCommand(uow),
    position: createPositionService({
      positionRepository: repositories.position,
      customAttributeDefinitions: repositories.customAttribute,
      uow: mapUnitOfWork(uow, (tx) => ({
        positionRepository: tx.repositories.position,
        customAttributeDefinitions: tx.repositories.customAttribute,
        auditService: tx.auditService,
        userDocumentInvalidation: tx.userDocumentInvalidation,
      })),
    }),
    user: createUserService({
      userRepository: repositories.user,
      customAttributeDefinitions: repositories.customAttribute,
      employmentRepository: repositories.employment,
      roleAssignmentResolver: { resolveEffectiveRoles: async () => new Map() },
      roleRepository: repositories.role,

      passwordHasher: { hashPassword: async (password) => `hash:${password}` },
      random: { uuid: randomUUID, password: () => "Random123!" },
      sessionRevocation: { revokeUserSessions: async () => undefined },
      subjectAccessLifecycle: createPostgresSubjectAccessLifecycle(fixture.subjectIdentifier, now),
      uow: mapUnitOfWork(uow, (tx) => ({
        userRepository: tx.repositories.user,
        customAttributeDefinitions: tx.repositories.customAttribute,
        auditService: tx.auditService,
        subjectAccessMutation: tx.subjectAccessMutation,
        userDocumentInvalidation: tx.userDocumentInvalidation,
      })),
    }),
  };
}

async function seedOutsideEmployment() {
  const { db } = getHarness();
  const user = await seedUser(db, { name: "Outside Holder", userType: UserType.Formal });
  const organization = await seedOrganization(db, {
    orgName: "Outside Organization",
    status: OrganizationStatus.Enable,
  });
  const position = await seedPosition(db, { posName: "Outside Position", status: PositionStatus.Enable });
  const employment = await seedEmployment(db, {
    userId: user.id,
    orgId: organization.id,
    posId: position.id,
    status: EmploymentStatus.Enable,
    startTime: "2026-08-19",
  });
  return {
    employmentId: employment.id,
    organizationCode: organization.orgCode,
    organizationId: organization.id,
    userId: user.id,
  };
}
