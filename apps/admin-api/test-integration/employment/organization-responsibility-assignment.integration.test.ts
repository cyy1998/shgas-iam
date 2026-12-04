import { describe, expect, mock, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createAdminApiRepositories } from "@admin-api/composition/repositories";
import { createAdminAuthorizationPolicy } from "@admin-api/services/admin-authorization/admin-authorization.policy";
import { createOrganizationService } from "@admin-api/services/organization/organization.service";
import { OrganizationResponsibilityAssignmentViewSchema } from "@admin-api/services/organization-responsibility/organization-responsibility.schema";
import { createOrganizationResponsibilityService } from "@admin-api/services/organization-responsibility/organization-responsibility.service";
import { createPositionService } from "@admin-api/services/position/position.service";
import { createUserService } from "@admin-api/services/user/user.service";
import { createChangeEmploymentAvailabilityUseCase } from "@admin-api/use-cases/employment/change-employment-availability/change-employment-availability.use-case";
import { createEndEmploymentUseCase } from "@admin-api/use-cases/employment/end-employment/end-employment.use-case";
import { createResignUserUseCase } from "@admin-api/use-cases/employment/resign-user/resign-user.use-case";
import { createTransferEmploymentUseCase } from "@admin-api/use-cases/employment/transfer-employment/transfer-employment.use-case";
import { createCreateOrganizationResponsibilityAssignmentUseCase } from "@admin-api/use-cases/organization-responsibility/create-assignment/create-assignment.use-case";
import { createManageOrganizationResponsibilityAssignmentLifecycleUseCase } from "@admin-api/use-cases/organization-responsibility/manage-assignment-lifecycle/manage-assignment-lifecycle.use-case";
import {
  EmploymentStatus,
  OrganizationLevel,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationResponsibilityTypeCode,
  OrganizationStatus,
  OrganizationType,
  PositionStatus,
  RoleAssignmentTargetType,
  UserStatus,
  UserType,
} from "@iam/contracts";
import type { DbClient } from "@iam/db";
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
} from "@iam/db/schema";
import { roleAssignments } from "@iam/db/schema/role-assignments";
import { createSubjectAccessTransitionRepository } from "@iam/db/subject-access-transition";
import { seedEmployment, seedPosition, seedUser, useDrizzlePostgresTestHarness } from "@iam/db/testing";
import { seedOrganization, seedOrgTree } from "@iam/db/testing/seed";
import { OrganizationHasOpenResponsibilityAssignmentError } from "@iam/domain/organization";
import {
  OrganizationResponsibilityAssignmentCardinalityConflictError,
  OrganizationResponsibilityAssignmentDuplicateOpenError,
  OrganizationResponsibilityAssignmentNotFoundError,
  OrganizationResponsibilityAssignmentUnmanageableConflictError,
} from "@iam/domain/organization-responsibility";
import { createSubjectAccessBarrier } from "@iam/subject-access";
import { createSubjectAccessLifecycle } from "@iam/subject-access/lifecycle";
import { createInMemorySubjectAccessStore } from "@iam/subject-access/testing";
import { captureRejection } from "@iam/test-support/assertions";
import { mapUnitOfWork } from "@iam/unit-of-work";
import { and, eq, inArray } from "drizzle-orm";
import {
  testFullOrganizationResponsibilityAuthorization,
  withTestFullOrganizationResponsibilityAuthorization,
} from "../../src/testing/admin-authorization";
import {
  createDocumentCommandUnitOfWork,
  createTestHrScopeResolver,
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

describe("Organization Responsibility Assignment PostgreSQL command", () => {
  test("commits Assignment, create audit, Profile Dirty, and then wakes the rebuild queue", async () => {
    const fixture = await seedScenario();
    const enqueueRebuildJobs = mockRebuildQueue();
    const useCase = createUseCase(fixture.now, enqueueRebuildJobs);

    const result = await useCase.execute(
      {
        employmentId: fixture.employmentId,
        targetOrganizationCode: "TARGET",
        typeCode: OrganizationResponsibilityTypeCode.Head,
      },
      {
        auditContext: {
          actorType: "admin",
          actorUserId: fixture.userId,
          sourceApp: "iam-admin",
        },
      },
    );
    expect(result).toEqual({ changed: true, result: { id: 1 } });

    expect(await getHarness().db.select().from(organizationResponsibilityAssignments)).toEqual([
      expect.objectContaining({
        id: 1,
        employmentId: fixture.employmentId,
        targetOrganizationId: fixture.targetOrganizationId,
        typeCode: OrganizationResponsibilityTypeCode.Head,
        status: OrganizationResponsibilityAssignmentStatus.Enable,
        startTime: fixture.now,
        endTime: null,
      }),
    ]);
    expect(await getHarness().db.select().from(auditLogs)).toEqual([
      expect.objectContaining({
        action: "admin.organization_responsibility_assignment.create",
        targetType: "organization_responsibility_assignment",
        targetId: 1,
      }),
    ]);
    expect(await getHarness().db.select().from(userDocumentRebuildStates)).toEqual([
      expect.objectContaining({
        userId: fixture.userId,
        reasonCodes: [UserDocumentRebuildReason.OrganizationResponsibilityAssignmentUpdated],
      }),
    ]);
    expect(enqueueRebuildJobs).toHaveBeenCalledWith([expect.objectContaining({ userId: fixture.userId })]);

    const service = fullAdminReads();
    const page = await service.listAssignments({
      orgCode: "TARGET",
      limit: 20,
    });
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
    await db.insert(roleAssignments).values({
      roleId: role.id,
      targetType: RoleAssignmentTargetType.Employment,
      targetId: fixture.employmentId,
    });
    const policy = createAdminAuthorizationPolicy({
      logger: { warn: mock() },
      hrAdministrationScopeResolver: createTestHrScopeResolver(db),
    });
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

    const head = await rawUseCase.execute(
      {
        employmentId: fixture.employmentId,
        targetOrganizationCode: "TARGET",
        typeCode: OrganizationResponsibilityTypeCode.Head,
      },
      options,
    );
    const supervising = await rawUseCase.execute(
      {
        employmentId: fixture.employmentId,
        targetOrganizationCode: "TARGET",
        typeCode: OrganizationResponsibilityTypeCode.Supervising,
      },
      options,
    );
    expect(head.result.id).toBeGreaterThan(0);
    expect(supervising.result.id).toBeGreaterThan(head.result.id);

    for (const input of [
      {
        employmentId: fixture.employmentId,
        targetOrganizationCode: outside.organizationCode,
      },
      {
        employmentId: outside.employmentId,
        targetOrganizationCode: "TARGET",
      },
      {
        employmentId: outside.employmentId,
        targetOrganizationCode: outside.organizationCode,
      },
    ]) {
      const failure = await captureRejection(
        rawUseCase.execute(
          {
            ...input,
            typeCode: OrganizationResponsibilityTypeCode.Supervising,
          },
          options,
        ),
      );
      expect(failure).toBeInstanceOf(OrganizationResponsibilityAssignmentNotFoundError);
    }

    const assignmentRows = await getHarness().db.select().from(organizationResponsibilityAssignments);
    const auditRows = await getHarness().db.select().from(auditLogs);
    const dirtyRows = await getHarness().db.select().from(userDocumentRebuildStates);
    expect(assignmentRows).toHaveLength(2);
    expect(assignmentRows.map((row) => row.typeCode).sort()).toEqual([
      OrganizationResponsibilityTypeCode.Head,
      OrganizationResponsibilityTypeCode.Supervising,
    ]);
    expect(auditRows).toHaveLength(2);
    expect(dirtyRows).toHaveLength(1);
    expect(dirtyRows[0]).toMatchObject({ userId: fixture.userId });
  });

  test("returns opaque scoped blockers for a full-admin Assignment with an invisible holder", async () => {
    const fixture = await seedScenario();
    const outside = await seedOutsideEmployment();
    const enqueueRebuildJobs = mockRebuildQueue();
    const fullCreate = createUseCase(fixture.now, enqueueRebuildJobs);
    const hidden = await fullCreate.execute({
      employmentId: outside.employmentId,
      targetOrganizationCode: "TARGET",
      typeCode: OrganizationResponsibilityTypeCode.Head,
    });
    const beforeAssignments = await getHarness().db.select().from(organizationResponsibilityAssignments);
    const beforeAudits = await getHarness().db.select().from(auditLogs);
    const beforeDirty = await getHarness().db.select().from(userDocumentRebuildStates);
    const db = getHarness().db;
    const actor = await seedHrActor(db, [fixture.holderOrganizationId, fixture.targetOrganizationId]);
    const policy = createAdminAuthorizationPolicy({
      logger: { warn: mock() },
      hrAdministrationScopeResolver: createTestHrScopeResolver(db),
    });
    const responsibilityAuthorization = await policy.getOrganizationResponsibilityAuthorization(actor);
    const scopedCreate = createRawUseCase(fixture.now, enqueueRebuildJobs);
    const createFailure = await captureRejection(
      scopedCreate.execute(
        {
          employmentId: fixture.employmentId,
          targetOrganizationCode: "TARGET",
          typeCode: OrganizationResponsibilityTypeCode.Head,
        },
        { authorization: responsibilityAuthorization },
      ),
    );
    expect(createFailure).toBeInstanceOf(OrganizationResponsibilityAssignmentUnmanageableConflictError);
    expect((createFailure as Error).message).toBe("责任槽位已占用；如果当前列表没有可管理记录，请联系完整管理员");
    expect(JSON.stringify(createFailure)).not.toContain(String(hidden.result.id));
    expect(JSON.stringify(createFailure)).not.toContain(String(outside.employmentId));

    const afterAssignments = await getHarness().db.select().from(organizationResponsibilityAssignments);
    const afterAudits = await getHarness().db.select().from(auditLogs);
    const afterDirty = await getHarness().db.select().from(userDocumentRebuildStates);
    expect(afterAssignments).toEqual(beforeAssignments);
    expect(afterAudits).toEqual(beforeAudits);
    expect(afterDirty).toEqual(beforeDirty);

    const unitOfWork = createUnitOfWork(fixture.now, enqueueRebuildJobs);
    const repositories = createAdminApiRepositories(getHarness().db);
    const organizationService = createOrganizationService({
      organizationRepository: repositories.organization,
      customAttributeDefinitions: repositories.customAttribute,
      responsibilityReader: repositories.organizationResponsibility,
      uow: mapUnitOfWork(unitOfWork, (tx) => ({
        auditService: tx.auditService,
        responsibilityParentLifecycle: tx.responsibilityParentLifecycle,
        organizationDocumentInvalidation: tx.organizationDocumentInvalidation,
        userDocumentInvalidation: tx.userDocumentInvalidation,
        organizationRepository: tx.repositories.organization,
        customAttributeDefinitions: tx.repositories.customAttribute,
      })),
    });
    const organizationAuthorization = await policy.getOrganizationAuthorization(actor);
    const detail = await organizationService.getOrganizationDetailByCodeForAdmin("TARGET", organizationAuthorization);
    const allowedActions = organizationAuthorization.getAllowedActions(detail.authorizationFacts);
    expect(allowedActions).toMatchObject({
      changeStatus: {
        allowed: false,
        reason: "UNMANAGEABLE_RESPONSIBILITY_BLOCKED",
      },
      delete: {
        allowed: false,
        reason: "UNMANAGEABLE_RESPONSIBILITY_BLOCKED",
      },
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
        clock: { nowDate: () => fixture.now },
        uow: mapUnitOfWork(unitOfWork, (tx) => ({
          assignmentStore: tx.repositories.organizationResponsibility,
          employmentReader: tx.repositories.organizationResponsibility,
          organizationReader: tx.repositories.organizationResponsibility,
          auditLogWriter: tx.auditService,
          userDocumentInvalidation: {
            recordChanges: failAfter(tx.userDocumentInvalidation.recordChanges, sentinel),
          },
        })),
      }),
    );
    const caught = await captureRejection(
      command.execute({
        employmentId: fixture.employmentId,
        targetOrganizationCode: "TARGET",
        typeCode: OrganizationResponsibilityTypeCode.Head,
      }),
    );
    expect(caught).toBe(sentinel);
    expect(await getHarness().db.select().from(organizationResponsibilityAssignments)).toEqual([]);
    expect(await getHarness().db.select().from(auditLogs)).toEqual([]);
    expect(await getHarness().db.select().from(userDocumentRebuildStates)).toEqual([]);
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

    const result = await useCase.execute({
      employmentId: fixture.employmentId,
      targetOrganizationCode: "TARGET",
      typeCode: OrganizationResponsibilityTypeCode.Supervising,
    });

    expect(result.result.id).toBeGreaterThan(0);
    expect(await getHarness().db.select().from(organizationResponsibilityAssignments)).toHaveLength(1);
    expect(await getHarness().db.select().from(auditLogs)).toHaveLength(1);
    expect(await getHarness().db.select().from(userDocumentRebuildStates)).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        afterCommit: "user_document.outbox.wake_up",
        err: wakeFailure,
        mode: "bestEffort",
      }),
      "best-effort afterCommit task failed",
    );
  });

  test("commits lifecycle changes and records no-op intent without new Dirty or rewritten periods", async () => {
    const fixture = await seedScenario();
    const enqueueRebuildJobs = mockRebuildQueue();
    const create = createUseCase(fixture.now, enqueueRebuildJobs);
    const created = await create.execute({
      employmentId: fixture.employmentId,
      targetOrganizationCode: "TARGET",
      typeCode: OrganizationResponsibilityTypeCode.Head,
    });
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
    ).toEqual([
      {
        status: OrganizationResponsibilityAssignmentStatus.Disable,
        startTime: fixture.now,
        endTime: fixture.now,
      },
    ]);
    expect(
      (await getHarness().db.select({ action: auditLogs.action }).from(auditLogs)).map((row) => row.action),
    ).toEqual([
      "admin.organization_responsibility_assignment.create",
      "admin.organization_responsibility_assignment.pause",
      "admin.organization_responsibility_assignment.pause",
      "admin.organization_responsibility_assignment.resume",
      "admin.organization_responsibility_assignment.end",
      "admin.organization_responsibility_assignment.end",
    ]);
    expect(await getHarness().db.select().from(userDocumentRebuildStates)).toHaveLength(1);
    expect(enqueueRebuildJobs).toHaveBeenCalledTimes(3);
    const dirty = await getHarness().db.select().from(userDocumentRebuildStates);
    expect(dirty[0]!.version).toBe("4");
    const audits = await getHarness().db.select().from(auditLogs);
    expect(audits).toMatchObject([true, true, false, true, true, false].map((changed) => ({ details: { changed } })));
    for (const command of ["pause", "resume"] as const) {
      const error = await captureRejection(lifecycle.execute({ id: created.result.id, command }));
      expect(error).toMatchObject({ httpStatus: 409 });
    }
    const afterInvalidAudits = await getHarness().db.select().from(auditLogs);
    expect(afterInvalidAudits).toEqual(audits);
    const later = createLifecycleUseCase(new Date(fixture.now.getTime() + 60_000), enqueueRebuildJobs);
    const retry = await later.execute({ id: created.result.id, command: "end" });
    expect(retry).toEqual({ changed: false, result: null });
    const ended = await getHarness().db.select().from(organizationResponsibilityAssignments);
    expect(ended[0]!.endTime).toEqual(fixture.now);
    const afterDirty = await getHarness().db.select().from(userDocumentRebuildStates);
    expect(afterDirty).toEqual(dirty);
  });

  test("authorizes scoped HR lifecycle across roots before idempotency with atomic audit and Dirty writes", async () => {
    const fixture = await seedScenario();
    const enqueueRebuildJobs = mockRebuildQueue();
    const created = await createHeadAssignment(fixture, enqueueRebuildJobs);
    await getHarness().db.delete(auditLogs);
    await getHarness().db.delete(userDocumentRebuildStates);
    enqueueRebuildJobs.mockClear();
    const lifecycle = createRawLifecycleUseCase(fixture.now, enqueueRebuildJobs);
    const crossRootAuthorization = await createHrOrganizationResponsibilityAuthorization([
      fixture.holderOrganizationId,
      fixture.targetOrganizationId,
    ]);

    for (const command of ["pause", "resume", "end"] as const) {
      const changed = await lifecycle.execute(
        { id: created.result.id, command },
        { authorization: crossRootAuthorization },
      );
      expect(changed).toEqual({ changed: true, result: null });
    }

    expect(
      await getHarness()
        .db.select({ status: organizationResponsibilityAssignments.status })
        .from(organizationResponsibilityAssignments),
    ).toEqual([{ status: OrganizationResponsibilityAssignmentStatus.Disable }]);
    expect(await getHarness().db.select({ action: auditLogs.action }).from(auditLogs)).toEqual([
      { action: "admin.organization_responsibility_assignment.pause" },
      { action: "admin.organization_responsibility_assignment.resume" },
      { action: "admin.organization_responsibility_assignment.end" },
    ]);
    expect(await getHarness().db.select().from(userDocumentRebuildStates)).toHaveLength(1);
    expect(enqueueRebuildJobs).toHaveBeenCalledTimes(3);

    for (const organizationIds of [[fixture.holderOrganizationId], [fixture.targetOrganizationId], []]) {
      const reducedAuthorization = await createHrOrganizationResponsibilityAuthorization(organizationIds);
      const caught = await lifecycle
        .execute({ id: created.result.id, command: "end" }, { authorization: reducedAuthorization })
        .catch((error) => error);
      expect(caught).toBeInstanceOf(OrganizationResponsibilityAssignmentNotFoundError);
    }
    const guessedIdFailure = await lifecycle
      .execute({ id: created.result.id + 10_000, command: "pause" }, { authorization: crossRootAuthorization })
      .catch((error) => error);
    expect(guessedIdFailure).toBeInstanceOf(OrganizationResponsibilityAssignmentNotFoundError);
    expect(await getHarness().db.select({ action: auditLogs.action }).from(auditLogs)).toHaveLength(3);
    expect(await getHarness().db.select().from(userDocumentRebuildStates)).toHaveLength(1);
    expect(enqueueRebuildJobs).toHaveBeenCalledTimes(3);
  });

  test("serializes concurrent Pause requests and records both intents with one change", async () => {
    const fixture = await seedScenario();
    const enqueueRebuildJobs = mockRebuildQueue();
    const created = await createHeadAssignment(fixture, enqueueRebuildJobs);
    await getHarness().db.delete(auditLogs);
    await getHarness().db.delete(userDocumentRebuildStates);
    enqueueRebuildJobs.mockClear();
    const lifecycle = createLifecycleUseCase(fixture.now, enqueueRebuildJobs);

    const results = await Promise.all([
      lifecycle.execute({ id: created.result.id, command: "pause" }),
      lifecycle.execute({ id: created.result.id, command: "pause" }),
    ]);
    expect(results.map((result) => result.changed).sort()).toEqual([false, true]);
    expect(results.map((result) => result.result)).toEqual([null, null]);

    expect(
      await getHarness()
        .db.select({ status: organizationResponsibilityAssignments.status })
        .from(organizationResponsibilityAssignments),
    ).toEqual([{ status: OrganizationResponsibilityAssignmentStatus.Pause }]);
    expect(await getHarness().db.select({ action: auditLogs.action }).from(auditLogs)).toEqual([
      { action: "admin.organization_responsibility_assignment.pause" },
      { action: "admin.organization_responsibility_assignment.pause" },
    ]);
    expect(await getHarness().db.select().from(userDocumentRebuildStates)).toHaveLength(1);
    expect(enqueueRebuildJobs).toHaveBeenCalled();
  });

  test("atomically pauses an Employment and all selected Assignments with durable source receipts", async () => {
    const fixture = await seedScenario();
    const enqueueRebuildJobs = mockRebuildQueue();
    await getHarness()
      .db.insert(organizationResponsibilityAssignments)
      .values([
        {
          employmentId: fixture.employmentId,
          targetOrganizationId: fixture.targetOrganizationId,
          typeCode: OrganizationResponsibilityTypeCode.Head,
          status: OrganizationResponsibilityAssignmentStatus.Enable,
          startTime: fixture.now,
        },
        {
          employmentId: fixture.employmentId,
          targetOrganizationId: fixture.targetOrganizationId,
          typeCode: OrganizationResponsibilityTypeCode.Supervising,
          status: OrganizationResponsibilityAssignmentStatus.Enable,
          startTime: fixture.now,
        },
      ]);

    const lifecycle = createEmploymentAvailabilityUseCase(fixture.now, enqueueRebuildJobs);
    const paused = await lifecycle.execute(
      { command: "pause", employmentId: fixture.employmentId },
      {
        auditContext: {
          actorType: "admin",
          actorUserId: fixture.userId,
          requestId: "req-parent-pause",
          traceId: "trace-parent-pause",
        },
      },
    );
    expect(paused).toEqual({ changed: true, result: null });

    expect(
      await getHarness()
        .db.select({ status: employments.status })
        .from(employments)
        .where(eq(employments.id, fixture.employmentId)),
    ).toEqual([{ status: EmploymentStatus.Pause }]);
    expect(
      await getHarness()
        .db.select({ status: organizationResponsibilityAssignments.status })
        .from(organizationResponsibilityAssignments),
    ).toEqual([
      { status: OrganizationResponsibilityAssignmentStatus.Pause },
      { status: OrganizationResponsibilityAssignmentStatus.Pause },
    ]);
    expect(
      await getHarness().db.select({ action: auditLogs.action, details: auditLogs.details }).from(auditLogs),
    ).toEqual([
      expect.objectContaining({
        action: "admin.organization_responsibility_assignment.pause",
        details: expect.objectContaining({
          cause: {
            action: "pause",
            employmentId: fixture.employmentId,
            kind: "employment",
          },
        }),
      }),
      expect.objectContaining({
        action: "admin.organization_responsibility_assignment.pause",
        details: expect.objectContaining({
          cause: {
            action: "pause",
            employmentId: fixture.employmentId,
            kind: "employment",
          },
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
    const fixture = await seedScenario();
    const enqueueRebuildJobs = mockRebuildQueue();
    const created = await createHeadAssignment(fixture, enqueueRebuildJobs);
    await getHarness().db.delete(auditLogs);
    await getHarness().db.delete(userDocumentRebuildStates);
    enqueueRebuildJobs.mockClear();
    const expected = new Error("parent audit unavailable");
    const parentPause = createChangeEmploymentAvailabilityUseCase({
      clock: { nowDate: () => fixture.now },
      uow: mapUnitOfWork(createUnitOfWork(fixture.now, enqueueRebuildJobs), (tx) => ({
        employmentStore: tx.repositories.employment,
        organizationReader: tx.repositories.organization,
        responsibilityParentLifecycle: tx.responsibilityParentLifecycle,
        userDocumentInvalidation: tx.userDocumentInvalidation,
        auditLogWriter: {
          recordAuditLog: async (input) => {
            if (input.action === "admin.employment.pause") throw expected;
            await tx.auditService.recordAuditLog(input);
          },
        },
      })),
    });

    const caught = await captureRejection(
      parentPause.execute({
        command: "pause",
        employmentId: fixture.employmentId,
      }),
    );
    expect(caught).toBe(expected);
    expect(
      await getHarness()
        .db.select({ status: employments.status })
        .from(employments)
        .where(eq(employments.id, fixture.employmentId)),
    ).toEqual([{ status: EmploymentStatus.Enable }]);
    expect(
      await getHarness()
        .db.select({ status: organizationResponsibilityAssignments.status })
        .from(organizationResponsibilityAssignments)
        .where(eq(organizationResponsibilityAssignments.id, created.result.id)),
    ).toEqual([{ status: OrganizationResponsibilityAssignmentStatus.Enable }]);
    expect(await getHarness().db.select().from(auditLogs)).toEqual([]);
    expect(await getHarness().db.select().from(userDocumentRebuildStates)).toEqual([]);
    expect(enqueueRebuildJobs).not.toHaveBeenCalled();
  });

  test("does not resurrect or re-audit an Assignment End that wins a row-lock race with parent Pause", async () => {
    const fixture = await seedScenario();
    const enqueueRebuildJobs = mockRebuildQueue();
    const created = await createHeadAssignment(fixture, enqueueRebuildJobs);
    await getHarness().db.delete(auditLogs);
    await getHarness().db.delete(userDocumentRebuildStates);
    enqueueRebuildJobs.mockClear();

    const directEndReachedAudit = Promise.withResolvers<void>();
    const releaseDirectEnd = Promise.withResolvers<void>();
    const directEnd = withTestFullOrganizationResponsibilityAuthorization(
      createManageOrganizationResponsibilityAssignmentLifecycleUseCase({
        clock: { nowDate: () => fixture.now },
        uow: mapUnitOfWork(createUnitOfWork(fixture.now, enqueueRebuildJobs), (tx) => ({
          assignmentStore: tx.repositories.organizationResponsibility,
          userDocumentInvalidation: tx.userDocumentInvalidation,
          auditLogWriter: {
            recordAuditLog: async (input) => {
              directEndReachedAudit.resolve();
              await releaseDirectEnd.promise;
              await tx.auditService.recordAuditLog(input);
            },
          },
        })),
      }),
    );
    const parentPause = createEmploymentAvailabilityUseCase(fixture.now, enqueueRebuildJobs);

    const direct = directEnd.execute({ command: "end", id: created.result.id });
    let parent: ReturnType<typeof parentPause.execute> | undefined;
    try {
      await waitForGateOrOperationFailure(
        directEndReachedAudit.promise,
        direct,
        "direct End did not acquire the Assignment row lock",
      );
      parent = parentPause.execute({
        command: "pause",
        employmentId: fixture.employmentId,
      });
      await waitForPostgresLock(getHarness().sql, "organization_responsibility_assignment");
      releaseDirectEnd.resolve();
      const directResult = await direct;
      expect(directResult).toEqual({ changed: true, result: null });
      const parentResult = await parent;
      expect(parentResult).toEqual({ changed: true, result: null });
    } finally {
      releaseDirectEnd.resolve();
      await direct.catch(() => undefined);
      await parent?.catch(() => undefined);
    }

    expect(
      await getHarness()
        .db.select({
          endTime: organizationResponsibilityAssignments.endTime,
          status: organizationResponsibilityAssignments.status,
        })
        .from(organizationResponsibilityAssignments)
        .where(eq(organizationResponsibilityAssignments.id, created.result.id)),
    ).toEqual([
      {
        endTime: fixture.now,
        status: OrganizationResponsibilityAssignmentStatus.Disable,
      },
    ]);
    expect(await getHarness().db.select({ action: auditLogs.action }).from(auditLogs)).toEqual([
      { action: "admin.organization_responsibility_assignment.end" },
      { action: "admin.employment.pause" },
    ]);
  });

  test("ends an Employment and every Open Assignment at one transaction time", async () => {
    const fixture = await seedScenario();
    const enqueueRebuildJobs = mockRebuildQueue();
    const created = await createHeadAssignment(fixture, enqueueRebuildJobs);
    await getHarness().db.delete(auditLogs);
    await getHarness().db.delete(userDocumentRebuildStates);
    enqueueRebuildJobs.mockClear();

    await createEndEmploymentUseCase({
      clock: { nowDate: () => fixture.now },
      uow: mapUnitOfWork(createUnitOfWork(fixture.now, enqueueRebuildJobs), (tx) => ({
        auditLogWriter: tx.auditService,
        employmentStore: tx.repositories.employment,
        responsibilityParentLifecycle: tx.responsibilityParentLifecycle,
        userDocumentInvalidation: tx.userDocumentInvalidation,
      })),
    }).execute({ employmentId: fixture.employmentId });

    expect(
      await getHarness()
        .db.select({ endTime: employments.endTime, status: employments.status })
        .from(employments)
        .where(eq(employments.id, fixture.employmentId)),
    ).toEqual([{ endTime: "2026-08-20", status: EmploymentStatus.Disable }]);
    expect(
      await getHarness()
        .db.select({
          endTime: organizationResponsibilityAssignments.endTime,
          status: organizationResponsibilityAssignments.status,
        })
        .from(organizationResponsibilityAssignments)
        .where(eq(organizationResponsibilityAssignments.id, created.result.id)),
    ).toEqual([
      {
        endTime: fixture.now,
        status: OrganizationResponsibilityAssignmentStatus.Disable,
      },
    ]);
    expect(
      await getHarness().db.select({ action: auditLogs.action, details: auditLogs.details }).from(auditLogs),
    ).toEqual([
      expect.objectContaining({
        action: "admin.organization_responsibility_assignment.end",
        details: expect.objectContaining({
          cause: {
            action: "end",
            employmentId: fixture.employmentId,
            kind: "employment",
          },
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
    const created = await createUseCase(fixture.now, enqueueRebuildJobs).execute({
      employmentId: fixture.employmentId,
      targetOrganizationCode: "TARGET",
      typeCode: OrganizationResponsibilityTypeCode.Supervising,
    });
    await getHarness().db.delete(auditLogs);
    await getHarness().db.delete(userDocumentRebuildStates);
    enqueueRebuildJobs.mockClear();

    const result = await createTransferEmploymentUseCase({
      clock: { nowDate: () => fixture.now },
      uow: mapUnitOfWork(createUnitOfWork(fixture.now, enqueueRebuildJobs), (tx) => ({
        auditLogWriter: tx.auditService,
        employmentStore: tx.repositories.employment,
        organizationReader: tx.repositories.organization,
        positionReader: tx.repositories.position,
        responsibilityParentLifecycle: tx.responsibilityParentLifecycle,
        userDocumentInvalidation: tx.userDocumentInvalidation,
        userReader: tx.repositories.user,
      })),
    }).execute({
      employmentId: fixture.employmentId,
      newOrgCode: "TARGET",
      newPosCode: "SECOND",
      isPrimary: false,
    });

    expect(
      await getHarness()
        .db.select({ status: organizationResponsibilityAssignments.status })
        .from(organizationResponsibilityAssignments)
        .where(eq(organizationResponsibilityAssignments.id, created.result.id)),
    ).toEqual([{ status: OrganizationResponsibilityAssignmentStatus.Disable }]);
    expect(
      await getHarness()
        .db.select({ id: organizationResponsibilityAssignments.id })
        .from(organizationResponsibilityAssignments)
        .where(eq(organizationResponsibilityAssignments.employmentId, result.result.id)),
    ).toEqual([]);
    expect(
      await getHarness()
        .db.select({ details: auditLogs.details })
        .from(auditLogs)
        .where(eq(auditLogs.action, "admin.organization_responsibility_assignment.end")),
    ).toEqual([
      expect.objectContaining({
        details: expect.objectContaining({
          cause: {
            action: "transfer",
            employmentId: fixture.employmentId,
            kind: "employment",
          },
        }),
      }),
    ]);
    expect(enqueueRebuildJobs).toHaveBeenCalled();
  });

  test("rejects scoped HR resignation when production readers find any out-of-scope Open Employment", async () => {
    const fixture = await seedScenario();
    const [outsidePosition] = await getHarness()
      .db.insert(positions)
      .values({
        posCode: "OUTSIDE",
        posName: "Outside Position",
        status: PositionStatus.Enable,
      })
      .returning({ id: positions.id });
    const [outsideEmployment] = await getHarness()
      .db.insert(employments)
      .values({
        userId: fixture.userId,
        orgId: fixture.targetOrganizationId,
        posId: outsidePosition!.id,
        status: EmploymentStatus.Enable,
        startTime: "2026-08-19",
      })
      .returning({ id: employments.id });
    const enqueueRebuildJobs = mockRebuildQueue();
    const userRepository = createAdminApiRepositories(getHarness().db).user;
    const subject = await userRepository.getUserByUsernameForAdmin("holder");
    if (subject === null) throw new Error("mixed-scope resignation fixture user is missing");
    const revokeUserSessions = mock(async () => undefined);
    const resign = createResignUserUseCase({
      clock: { nowDate: () => fixture.now },
      sessionRevocation: { prepareUserSessionRevocation: async () => ({ revoke: revokeUserSessions }) },
      subjectAccessLifecycle: createPostgresSubjectAccessLifecycle(subject.subjectIdentifier, fixture.now),
      userReader: userRepository,
      uow: mapUnitOfWork(createUnitOfWork(fixture.now, enqueueRebuildJobs), (tx) => ({
        auditLogWriter: tx.auditService,
        employmentStore: tx.repositories.employment,
        responsibilityParentLifecycle: tx.responsibilityParentLifecycle,
        subjectAccessMutation: tx.subjectAccessMutation,
        userDocumentInvalidation: tx.userDocumentInvalidation,
        userStore: tx.repositories.user,
      })),
    });

    const caught = await captureRejection(
      resign.execute({ username: "holder" }, { authorization: await createHolderRootUserAuthorization(fixture) }),
    );

    expect(caught).toMatchObject({ httpStatus: 403 });
    expect(
      await getHarness()
        .db.select({
          endTime: employments.endTime,
          id: employments.id,
          status: employments.status,
        })
        .from(employments)
        .where(eq(employments.userId, fixture.userId))
        .orderBy(employments.id),
    ).toEqual([
      {
        endTime: null,
        id: fixture.employmentId,
        status: EmploymentStatus.Enable,
      },
      {
        endTime: null,
        id: outsideEmployment!.id,
        status: EmploymentStatus.Enable,
      },
    ]);
    expect(
      await getHarness().db.select({ status: users.status }).from(users).where(eq(users.id, fixture.userId)),
    ).toEqual([{ status: UserStatus.Enable }]);
    expect(await getHarness().db.select().from(auditLogs)).toEqual([]);
    expect(await getHarness().db.select().from(userDocumentRebuildStates)).toEqual([]);
    expect(await getHarness().db.select().from(subjectAccessTransitions)).toEqual([]);
    expect(enqueueRebuildJobs).not.toHaveBeenCalled();
    expect(revokeUserSessions).not.toHaveBeenCalled();
  });

  test("rejects every zero-Open non-retry User through production readers without writes", async () => {
    const fixture = await seedScenario();
    await getHarness()
      .db.update(employments)
      .set({
        endTime: "2026-08-20",
        status: EmploymentStatus.Disable,
      })
      .where(eq(employments.id, fixture.employmentId));
    await getHarness()
      .db.update(employments)
      .set({
        endTime: "2026-08-20",
        orgId: fixture.targetOrganizationId,
        status: EmploymentStatus.Disable,
      })
      .where(eq(employments.id, fixture.secondEmploymentId));
    await getHarness().db.update(users).set({ status: UserStatus.Disable }).where(eq(users.id, fixture.secondUserId));

    const enqueueRebuildJobs = mockRebuildQueue();
    const revokeUserSessions = mock(async () => undefined);
    const userRepository = createAdminApiRepositories(getHarness().db).user;
    const holder = await userRepository.getUserByUsernameForAdmin("holder");
    const secondHolder = await userRepository.getUserByUsernameForAdmin("second-holder");
    if (holder === null || secondHolder === null) throw new Error("zero-Open resignation fixture user is missing");
    const createResign = (subjectIdentifier: string) =>
      createResignUserUseCase({
        clock: { nowDate: () => fixture.now },
        sessionRevocation: { prepareUserSessionRevocation: async () => ({ revoke: revokeUserSessions }) },
        subjectAccessLifecycle: createPostgresSubjectAccessLifecycle(subjectIdentifier, fixture.now),
        userReader: userRepository,
        uow: mapUnitOfWork(createUnitOfWork(fixture.now, enqueueRebuildJobs), (tx) => ({
          auditLogWriter: tx.auditService,
          employmentStore: tx.repositories.employment,
          responsibilityParentLifecycle: tx.responsibilityParentLifecycle,
          subjectAccessMutation: tx.subjectAccessMutation,
          userDocumentInvalidation: tx.userDocumentInvalidation,
          userStore: tx.repositories.user,
        })),
      });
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
    expect(await getHarness().db.select().from(auditLogs)).toEqual([]);
    expect(await getHarness().db.select().from(userDocumentRebuildStates)).toEqual([]);
    expect(await getHarness().db.select().from(subjectAccessTransitions)).toEqual([]);
    expect(enqueueRebuildJobs).not.toHaveBeenCalled();
    expect(revokeUserSessions).not.toHaveBeenCalled();
  });

  test("atomically commits scoped HR resignation through production Subject Access and accepts only its completed retry", async () => {
    const fixture = await seedScenario();
    const [secondResignationPosition] = await getHarness()
      .db.insert(positions)
      .values({
        posCode: "RESIGN_SECOND",
        posName: "Second Resignation Position",
        status: PositionStatus.Enable,
      })
      .returning({ id: positions.id });
    const [secondResignationEmployment] = await getHarness()
      .db.insert(employments)
      .values({
        userId: fixture.userId,
        orgId: fixture.holderRootOrganizationId,
        posId: secondResignationPosition!.id,
        status: EmploymentStatus.Enable,
        startTime: "2026-08-20",
      })
      .returning({ id: employments.id });
    const enqueueRebuildJobs = mockRebuildQueue();
    const create = createUseCase(fixture.now, enqueueRebuildJobs);
    await create.execute({
      employmentId: fixture.employmentId,
      targetOrganizationCode: "TARGET",
      typeCode: OrganizationResponsibilityTypeCode.Head,
    });
    await create.execute({
      employmentId: fixture.employmentId,
      targetOrganizationCode: "HOLDER_ROOT",
      typeCode: OrganizationResponsibilityTypeCode.Supervising,
    });
    await create.execute({
      employmentId: secondResignationEmployment!.id,
      targetOrganizationCode: "TARGET",
      typeCode: OrganizationResponsibilityTypeCode.Supervising,
    });
    await getHarness().db.delete(auditLogs);
    await getHarness().db.delete(userDocumentRebuildStates);
    enqueueRebuildJobs.mockClear();

    const userRepository = createAdminApiRepositories(getHarness().db).user;
    const subject = await userRepository.getUserByUsernameForAdmin("holder");
    if (subject === null) throw new Error("resignation fixture user is missing");
    const authorization = await createHolderRootUserAuthorization(fixture);
    const committedSnapshots: Array<{
      employmentStatuses: EmploymentStatus[];
      userStatus: UserStatus;
    }> = [];
    const revokeUserSessions = mock(async () => {
      const employmentRows = await getHarness()
        .db.select({ status: employments.status })
        .from(employments)
        .where(eq(employments.userId, fixture.userId))
        .orderBy(employments.id);
      const [userRow] = await getHarness()
        .db.select({ status: users.status })
        .from(users)
        .where(eq(users.id, fixture.userId));
      committedSnapshots.push({
        employmentStatuses: employmentRows.map((row) => row.status),
        userStatus: userRow!.status,
      });
      throw new Error("session revocation unavailable");
    });
    const resign = createResignUserUseCase({
      clock: { nowDate: () => fixture.now },
      sessionRevocation: { prepareUserSessionRevocation: async () => ({ revoke: revokeUserSessions }) },
      subjectAccessLifecycle: createPostgresSubjectAccessLifecycle(subject.subjectIdentifier, fixture.now),
      userReader: userRepository,
      uow: mapUnitOfWork(createUnitOfWork(fixture.now, enqueueRebuildJobs), (tx) => ({
        auditLogWriter: tx.auditService,
        employmentStore: tx.repositories.employment,
        responsibilityParentLifecycle: tx.responsibilityParentLifecycle,
        subjectAccessMutation: tx.subjectAccessMutation,
        userDocumentInvalidation: tx.userDocumentInvalidation,
        userStore: tx.repositories.user,
      })),
    });

    const firstResult = await resign.execute({ username: "holder" }, { authorization });
    expect(firstResult).toEqual({ changed: true, result: null });

    expect(
      await getHarness()
        .db.select({ status: organizationResponsibilityAssignments.status })
        .from(organizationResponsibilityAssignments),
    ).toEqual([
      { status: OrganizationResponsibilityAssignmentStatus.Disable },
      { status: OrganizationResponsibilityAssignmentStatus.Disable },
      { status: OrganizationResponsibilityAssignmentStatus.Disable },
    ]);
    expect(
      await getHarness().db.select({ status: users.status }).from(users).where(eq(users.id, fixture.userId)),
    ).toEqual([{ status: UserStatus.Disable }]);
    expect(
      await getHarness()
        .db.select({
          endTime: employments.endTime,
          isPrimary: employments.isPrimary,
          status: employments.status,
        })
        .from(employments)
        .where(eq(employments.userId, fixture.userId))
        .orderBy(employments.id),
    ).toEqual([
      {
        endTime: "2026-08-20",
        isPrimary: false,
        status: EmploymentStatus.Disable,
      },
      {
        endTime: "2026-08-20",
        isPrimary: false,
        status: EmploymentStatus.Disable,
      },
    ]);
    expect(
      await getHarness()
        .db.select({ details: auditLogs.details })
        .from(auditLogs)
        .where(eq(auditLogs.action, "admin.organization_responsibility_assignment.end")),
    ).toEqual([
      expect.objectContaining({
        details: expect.objectContaining({
          cause: { action: "resignation", kind: "user", userId: fixture.userId },
        }),
      }),
      expect.objectContaining({
        details: expect.objectContaining({
          cause: { action: "resignation", kind: "user", userId: fixture.userId },
        }),
      }),
      expect.objectContaining({
        details: expect.objectContaining({
          cause: { action: "resignation", kind: "user", userId: fixture.userId },
        }),
      }),
    ]);
    await expectCompletedUserDocumentSources(getHarness().db, fixture.userId, [
      "user",
      "employment",
      "organization-responsibility-assignment",
    ]);
    expect(
      await getHarness()
        .db.select({ action: auditLogs.action })
        .from(auditLogs)
        .where(eq(auditLogs.action, "admin.employment.resign_user")),
    ).toEqual([{ action: "admin.employment.resign_user" }]);
    expect(enqueueRebuildJobs).toHaveBeenCalled();
    expect(committedSnapshots).toEqual([
      {
        employmentStatuses: [EmploymentStatus.Disable, EmploymentStatus.Disable],
        userStatus: UserStatus.Disable,
      },
    ]);
    expect(
      await getHarness()
        .db.select({
          status: subjectAccessTransitions.status,
          targetState: subjectAccessTransitions.targetState,
        })
        .from(subjectAccessTransitions),
    ).toEqual([{ status: "committed", targetState: "disabled" }]);

    const auditRowsBeforeRetry = await getHarness().db.select().from(auditLogs);
    const dirtyRowsBeforeRetry = await getHarness().db.select().from(userDocumentRebuildStates);
    const retryResult = await resign.execute({ username: "holder" }, { authorization });

    expect(retryResult).toEqual({ changed: false, result: null });
    const auditRowsAfterRetry = await getHarness().db.select().from(auditLogs);
    expect(auditRowsAfterRetry).toHaveLength(auditRowsBeforeRetry.length + 1);
    expect(auditRowsAfterRetry.at(-1)).toMatchObject({
      action: "admin.employment.resign_user",
      details: { changed: false },
    });
    expect(await getHarness().db.select().from(userDocumentRebuildStates)).toEqual(dirtyRowsBeforeRetry);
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
        .db.select({
          status: subjectAccessTransitions.status,
          targetState: subjectAccessTransitions.targetState,
        })
        .from(subjectAccessTransitions),
    ).toEqual([
      { status: "committed", targetState: "disabled" },
      { status: "committed", targetState: "disabled" },
    ]);
  });

  test("rolls back every resignation database fact when the final business audit fails", async () => {
    const fixture = await seedScenario();
    const enqueueRebuildJobs = mockRebuildQueue();
    const created = await createHeadAssignment(fixture, enqueueRebuildJobs);
    await getHarness().db.delete(auditLogs);
    await getHarness().db.delete(userDocumentRebuildStates);
    enqueueRebuildJobs.mockClear();

    const userRepository = createAdminApiRepositories(getHarness().db).user;
    const subject = await userRepository.getUserByUsernameForAdmin("holder");
    if (subject === null) throw new Error("resignation rollback fixture user is missing");
    const authorization = await createHolderRootUserAuthorization(fixture);
    const expected = new Error("resignation audit unavailable");
    const revokeUserSessions = mock(async () => undefined);
    const resign = createResignUserUseCase({
      clock: { nowDate: () => fixture.now },
      sessionRevocation: { prepareUserSessionRevocation: async () => ({ revoke: revokeUserSessions }) },
      subjectAccessLifecycle: createPostgresSubjectAccessLifecycle(subject.subjectIdentifier, fixture.now),
      userReader: userRepository,
      uow: mapUnitOfWork(createUnitOfWork(fixture.now, enqueueRebuildJobs), (tx) => ({
        employmentStore: tx.repositories.employment,
        responsibilityParentLifecycle: tx.responsibilityParentLifecycle,
        subjectAccessMutation: tx.subjectAccessMutation,
        userDocumentInvalidation: tx.userDocumentInvalidation,
        userStore: tx.repositories.user,
        auditLogWriter: {
          recordAuditLog: async (input) => {
            if (input.action === "admin.employment.resign_user") throw expected;
            await tx.auditService.recordAuditLog(input);
          },
        },
      })),
    });

    const caught = await captureRejection(resign.execute({ username: "holder" }, { authorization }));

    expect(caught).toBe(expected);
    expect(
      await getHarness()
        .db.select({
          endTime: employments.endTime,
          status: employments.status,
        })
        .from(employments)
        .where(eq(employments.id, fixture.employmentId)),
    ).toEqual([{ endTime: null, status: EmploymentStatus.Enable }]);
    expect(
      await getHarness()
        .db.select({
          endTime: organizationResponsibilityAssignments.endTime,
          status: organizationResponsibilityAssignments.status,
        })
        .from(organizationResponsibilityAssignments)
        .where(eq(organizationResponsibilityAssignments.id, created.result.id)),
    ).toEqual([
      {
        endTime: null,
        status: OrganizationResponsibilityAssignmentStatus.Enable,
      },
    ]);
    expect(
      await getHarness().db.select({ status: users.status }).from(users).where(eq(users.id, fixture.userId)),
    ).toEqual([{ status: UserStatus.Enable }]);
    expect(await getHarness().db.select().from(auditLogs)).toEqual([]);
    expect(await getHarness().db.select().from(userDocumentRebuildStates)).toEqual([]);
    expect(
      await getHarness()
        .db.select({
          status: subjectAccessTransitions.status,
          targetState: subjectAccessTransitions.targetState,
        })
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
      .values({
        employmentId: fixture.employmentId,
        targetOrganizationId: fixture.holderOrganizationId,
        typeCode: OrganizationResponsibilityTypeCode.Head,
        status: OrganizationResponsibilityAssignmentStatus.Enable,
        startTime: fixture.now,
      })
      .returning({ id: organizationResponsibilityAssignments.id });
    expect(await repository.hasOpenAssignmentTargetingOrganizationSubtree(fixture.holderRootOrganizationId)).toBe(true);
    await getHarness()
      .db.update(organizationResponsibilityAssignments)
      .set({
        endTime: fixture.now,
        status: OrganizationResponsibilityAssignmentStatus.Disable,
      })
      .where(eq(organizationResponsibilityAssignments.id, created!.id));
    expect(await repository.hasOpenAssignmentTargetingOrganizationSubtree(fixture.holderRootOrganizationId)).toBe(
      false,
    );
  });

  test("serializes direct Resume then Pause and leaves ordinary parents unlocked", async () => {
    const fixture = await seedScenario();
    const producer = mockRebuildQueue();
    const created = await createHeadAssignment(fixture, producer);
    const lifecycle = createLifecycleUseCase(fixture.now, producer);
    await lifecycle.execute({ id: created.result.id, command: "pause" });
    await getHarness().db.delete(auditLogs);
    await getHarness().db.delete(userDocumentRebuildStates);
    producer.mockClear();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const gated = withTestFullOrganizationResponsibilityAuthorization(
      createManageOrganizationResponsibilityAssignmentLifecycleUseCase({
        clock: { nowDate: () => fixture.now },
        uow: mapUnitOfWork(createUnitOfWork(fixture.now, producer), (tx) => ({
          assignmentStore: tx.repositories.organizationResponsibility,
          userDocumentInvalidation: tx.userDocumentInvalidation,
          auditLogWriter: {
            recordAuditLog: async (input) => {
              await tx.auditService.recordAuditLog(input);
              entered.resolve();
              await release.promise;
            },
          },
        })),
      }),
    );
    const resume = gated.execute({ id: created.result.id, command: "resume" });
    let pause: ReturnType<typeof lifecycle.execute> | undefined;
    try {
      await waitForGateOrOperationFailure(entered.promise, resume, "Resume did not reach its audit gate");
      pause = lifecycle.execute({ id: created.result.id, command: "pause" });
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
    const rows = await getHarness().db.select().from(organizationResponsibilityAssignments);
    expect(rows[0]!.status).toBe(OrganizationResponsibilityAssignmentStatus.Pause);
    const audits = await getHarness().db.select().from(auditLogs);
    expect(audits.map((row) => row.action)).toEqual([
      "admin.organization_responsibility_assignment.resume",
      "admin.organization_responsibility_assignment.pause",
    ]);
    const dirty = await getHarness().db.select().from(userDocumentRebuildStates);
    expect(dirty[0]!.version).toBe("2");
    expect(producer).toHaveBeenCalledTimes(2);
  });

  test("proves Employment-Pause-vs-Assignment-Resume is optimistic and fails closed after the accepted anomaly", async () => {
    const fixture = await seedScenario();
    const enqueueRebuildJobs = mockRebuildQueue();
    const created = await createHeadAssignment(fixture, enqueueRebuildJobs);
    const assignmentLifecycle = createLifecycleUseCase(fixture.now, enqueueRebuildJobs);
    await assignmentLifecycle.execute({ command: "pause", id: created.result.id });

    const parentReachedAudit = Promise.withResolvers<void>();
    const releaseParent = Promise.withResolvers<void>();
    const parentUnitOfWork = createUnitOfWork(fixture.now, enqueueRebuildJobs);
    const parentPause = createChangeEmploymentAvailabilityUseCase({
      clock: { nowDate: () => fixture.now },
      uow: mapUnitOfWork(parentUnitOfWork, (tx) => ({
        employmentStore: tx.repositories.employment,
        organizationReader: tx.repositories.organization,
        responsibilityParentLifecycle: tx.responsibilityParentLifecycle,
        userDocumentInvalidation: tx.userDocumentInvalidation,
        auditLogWriter: {
          recordAuditLog: async (input) => {
            if (input.action === "admin.employment.pause") {
              parentReachedAudit.resolve();
              await releaseParent.promise;
            }
            await tx.auditService.recordAuditLog(input);
          },
        },
      })),
    });

    const parent = parentPause.execute({
      command: "pause",
      employmentId: fixture.employmentId,
    });
    try {
      await waitForGateOrOperationFailure(
        parentReachedAudit.promise,
        parent,
        "Employment Pause did not complete its Assignment cascade statement",
      );
      await assignmentLifecycle.execute({ command: "resume", id: created.result.id });
      releaseParent.resolve();
      await parent;
    } finally {
      releaseParent.resolve();
      await parent.catch(() => undefined);
    }

    expect(
      await getHarness()
        .db.select({ status: employments.status })
        .from(employments)
        .where(eq(employments.id, fixture.employmentId)),
    ).toEqual([{ status: EmploymentStatus.Pause }]);
    expect(
      await getHarness()
        .db.select({ status: organizationResponsibilityAssignments.status })
        .from(organizationResponsibilityAssignments)
        .where(eq(organizationResponsibilityAssignments.id, created.result.id)),
    ).toEqual([{ status: OrganizationResponsibilityAssignmentStatus.Enable }]);

    const service = fullAdminReads();
    await expectAssignmentReadsToFailClosed(service, created.result.id, "parent lifecycle is invalid");
  });

  test("rolls back Organization Pause when a concurrent Assignment commits before the final writer guard", async () => {
    const fixture = await seedScenario();
    const enqueueRebuildJobs = mockRebuildQueue();
    const parentReachedMutation = Promise.withResolvers<void>();
    const releaseParent = Promise.withResolvers<void>();
    const parentUnitOfWork = createUnitOfWork(fixture.now, enqueueRebuildJobs);
    const organizationRepository = createAdminApiRepositories(getHarness().db).organization;
    let guardCalls = 0;
    const organizationService = createOrganizationService({
      organizationRepository,
      customAttributeDefinitions: createAdminApiRepositories(getHarness().db).customAttribute,
      responsibilityReader: createAdminApiRepositories(getHarness().db).organizationResponsibility,
      uow: mapUnitOfWork(parentUnitOfWork, (tx) => ({
        auditService: tx.auditService,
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
        organizationDocumentInvalidation: tx.organizationDocumentInvalidation,
        userDocumentInvalidation: tx.userDocumentInvalidation,
        organizationRepository: tx.repositories.organization,
        customAttributeDefinitions: tx.repositories.customAttribute,
      })),
    });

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
    const afterParent = await inventory();
    expect(afterParent).toEqual(committedBeforeParent!);
    expect(createdId).toBeNumber();
    expect(
      await getHarness()
        .db.select({ status: organizations.status })
        .from(organizations)
        .where(eq(organizations.id, fixture.targetOrganizationId)),
    ).toEqual([{ status: OrganizationStatus.Enable }]);
    const service = fullAdminReads();
    const detail = await service.detailAssignment({ id: createdId! });
    expect(detail.id).toBe(createdId!);
  });

  test("proves Organization-Pause-vs-Create is optimistic after the final writer guard", async () => {
    const fixture = await seedScenario();
    const enqueueRebuildJobs = mockRebuildQueue();
    const parentReachedMutation = Promise.withResolvers<void>();
    const releaseParent = Promise.withResolvers<void>();
    const parentUnitOfWork = createUnitOfWork(fixture.now, enqueueRebuildJobs);
    const organizationRepository = createAdminApiRepositories(getHarness().db).organization;
    let guardCalls = 0;
    const organizationService = createOrganizationService({
      organizationRepository,
      customAttributeDefinitions: createAdminApiRepositories(getHarness().db).customAttribute,
      responsibilityReader: createAdminApiRepositories(getHarness().db).organizationResponsibility,
      uow: mapUnitOfWork(parentUnitOfWork, (tx) => ({
        auditService: tx.auditService,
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
        organizationDocumentInvalidation: tx.organizationDocumentInvalidation,
        userDocumentInvalidation: tx.userDocumentInvalidation,
        organizationRepository: tx.repositories.organization,
        customAttributeDefinitions: tx.repositories.customAttribute,
      })),
    });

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
    expect(
      await getHarness()
        .db.select({ status: organizations.status })
        .from(organizations)
        .where(eq(organizations.id, fixture.targetOrganizationId)),
    ).toEqual([{ status: OrganizationStatus.Pause }]);

    const service = fullAdminReads();
    await expectAssignmentReadsToFailClosed(service, createdId!, "parent lifecycle is invalid");
  });

  test("rolls back scoped HR lifecycle state when its audit write fails", async () => {
    const fixture = await seedScenario();
    const enqueueRebuildJobs = mockRebuildQueue();
    const create = createUseCase(fixture.now, enqueueRebuildJobs);
    const assignment = await create.execute({
      employmentId: fixture.employmentId,
      targetOrganizationCode: "TARGET",
      typeCode: OrganizationResponsibilityTypeCode.Head,
    });
    await getHarness().db.delete(auditLogs);
    await getHarness().db.delete(userDocumentRebuildStates);
    enqueueRebuildJobs.mockClear();
    const auditFailure = new Error("audit unavailable");
    const unitOfWork = createUnitOfWork(fixture.now, enqueueRebuildJobs);
    const lifecycle = createManageOrganizationResponsibilityAssignmentLifecycleUseCase({
      clock: { nowDate: () => fixture.now },
      uow: mapUnitOfWork(unitOfWork, (tx) => ({
        assignmentStore: tx.repositories.organizationResponsibility,
        auditLogWriter: {
          recordAuditLog: async () => {
            throw auditFailure;
          },
        },
        userDocumentInvalidation: tx.userDocumentInvalidation,
      })),
    });
    const authorization = await createHrOrganizationResponsibilityAuthorization([
      fixture.holderOrganizationId,
      fixture.targetOrganizationId,
    ]);

    const caught = await captureRejection(
      lifecycle.execute(
        {
          id: assignment.result.id,
          command: "pause",
        },
        { authorization },
      ),
    );
    expect(caught).toBe(auditFailure);

    expect(
      await getHarness()
        .db.select({ status: organizationResponsibilityAssignments.status })
        .from(organizationResponsibilityAssignments),
    ).toEqual([{ status: OrganizationResponsibilityAssignmentStatus.Enable }]);
    expect(await getHarness().db.select().from(auditLogs)).toEqual([]);
    expect(await getHarness().db.select().from(userDocumentRebuildStates)).toEqual([]);
    expect(enqueueRebuildJobs).not.toHaveBeenCalled();
  });

  test("rolls back direct End, its audit and Dirty when invalidation fails after writing", async () => {
    const fixture = await seedScenario();
    const producer = mockRebuildQueue();
    const created = await createHeadAssignment(fixture, producer);
    const beforeAssignments = await getHarness().db.select().from(organizationResponsibilityAssignments);
    const beforeAudits = await getHarness().db.select().from(auditLogs);
    const beforeDirty = await getHarness().db.select().from(userDocumentRebuildStates);
    producer.mockClear();
    const sentinel = new Error("fail after real dirty write");
    const command = withTestFullOrganizationResponsibilityAuthorization(
      createManageOrganizationResponsibilityAssignmentLifecycleUseCase({
        clock: { nowDate: () => fixture.now },
        uow: mapUnitOfWork(createUnitOfWork(fixture.now, producer), (tx) => ({
          assignmentStore: tx.repositories.organizationResponsibility,
          auditLogWriter: tx.auditService,
          userDocumentInvalidation: {
            recordChanges: failAfter(tx.userDocumentInvalidation.recordChanges, sentinel),
          },
        })),
      }),
    );
    const failure = await captureRejection(command.execute({ id: created.result.id, command: "end" }));
    expect(failure).toBe(sentinel);
    const assignments = await getHarness().db.select().from(organizationResponsibilityAssignments);
    const audits = await getHarness().db.select().from(auditLogs);
    const dirty = await getHarness().db.select().from(userDocumentRebuildStates);
    expect(assignments).toEqual(beforeAssignments);
    expect(audits).toEqual(beforeAudits);
    expect(dirty).toEqual(beforeDirty);
    expect(producer).not.toHaveBeenCalled();
  });

  test("paginates multiple Open supervising holders with an opaque stable-ID cursor", async () => {
    const fixture = await seedScenario();
    const producer = mockRebuildQueue();
    const useCase = createUseCase(fixture.now, producer);
    for (const employmentId of [fixture.employmentId, fixture.secondEmploymentId]) {
      await useCase.execute({
        employmentId,
        targetOrganizationCode: "TARGET",
        typeCode: OrganizationResponsibilityTypeCode.Supervising,
      });
    }
    const service = fullAdminReads();

    const firstPage = await service.listAssignments({
      orgCode: "TARGET",
      limit: 1,
    });
    expect(firstPage.items).toHaveLength(1);
    expect(firstPage.nextCursor).toBe(String(firstPage.items[0]!.id));
    const secondPage = await service.listAssignments({
      orgCode: "TARGET",
      cursor: firstPage.nextCursor!,
      limit: 1,
    });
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
        {
          employmentId: fixture.employmentId,
          targetOrganizationId: fixture.targetOrganizationId,
          typeCode: OrganizationResponsibilityTypeCode.Head,
          status: OrganizationResponsibilityAssignmentStatus.Enable,
          startTime: fixture.now,
        },
        {
          employmentId: fixture.secondEmploymentId,
          targetOrganizationId: fixture.targetOrganizationId,
          typeCode: OrganizationResponsibilityTypeCode.Supervising,
          status: OrganizationResponsibilityAssignmentStatus.Enable,
          startTime: fixture.now,
        },
        {
          employmentId: fixture.employmentId,
          targetOrganizationId: fixture.targetOrganizationId,
          typeCode: OrganizationResponsibilityTypeCode.Supervising,
          status: OrganizationResponsibilityAssignmentStatus.Disable,
          startTime: fixture.now,
          endTime: new Date(fixture.now.getTime() + 1_000),
        },
        {
          employmentId: fixture.employmentId,
          targetOrganizationId: outsideRoot.id,
          typeCode: OrganizationResponsibilityTypeCode.Supervising,
          status: OrganizationResponsibilityAssignmentStatus.Enable,
          startTime: fixture.now,
        },
      ])
      .returning({ id: organizationResponsibilityAssignments.id });
    const service = responsibilityReads();
    const scope = await createHrOrganizationResponsibilityAuthorization([
      fixture.holderOrganizationId,
      fixture.targetOrganizationId,
    ]);

    const first = await service.searchAssignments(
      { userText: "小明", lifecycle: "all", limit: 20, pageNum: 1, pageSize: 1 },
      scope,
    );
    expect(first.total).toBe(2);
    expect(first.items.map((item) => item.id)).toEqual([ended!.id]);
    const second = await service.searchAssignments(
      { userText: "ACCOUNT_A%", lifecycle: "all", limit: 20, pageNum: 2, pageSize: 1 },
      scope,
    );
    expect(second.total).toBe(2);
    expect(second.items.map((item) => item.id)).toEqual([head!.id]);
    const cursor = await service.searchAssignments({ userText: "王小", lifecycle: "all", limit: 1 }, scope);
    expect(cursor.items.map((item) => item.id)).toEqual([ended!.id]);
    expect(cursor.nextCursor).toBe(String(ended!.id));
    const cursorNext = await service.searchAssignments(
      { userText: "王小", lifecycle: "all", limit: 1, cursor: cursor.nextCursor! },
      scope,
    );
    expect(cursorNext.items.map((item) => item.id)).toEqual([head!.id]);
    const combined = await service.searchAssignments(
      {
        userText: "account-b",
        targetOrganizationCode: "TARGET",
        employmentId: fixture.secondEmploymentId,
        typeCode: OrganizationResponsibilityTypeCode.Supervising,
        lifecycle: "open",
        limit: 20,
        pageNum: 1,
        pageSize: 20,
      },
      scope,
    );
    expect(combined.total).toBe(1);
    expect(combined.items.map((item) => item.id)).toEqual([secondHolder!.id]);
    for (const userText of ["不存在的用户", "account-X%", "account_A_"]) {
      const missing = await service.searchAssignments(
        { userText, lifecycle: "all", limit: 20, pageNum: 1, pageSize: 20 },
        scope,
      );
      expect(missing).toEqual({ items: [], total: 0, nextCursor: null });
    }
    const full = await service.searchAssignments(
      { userText: "小明", lifecycle: "all", limit: 20, pageNum: 1, pageSize: 20 },
      testFullOrganizationResponsibilityAuthorization,
    );
    expect(full.total).toBe(3);
    expect(full.items.map((item) => item.id)).toEqual([outsideTarget!.id, ended!.id, head!.id]);
  });

  test("searches globally by target, Employment, Type, lifecycle, and cursor", async () => {
    const fixture = await seedScenario();
    const [head, paused, ended] = await getHarness()
      .db.insert(organizationResponsibilityAssignments)
      .values([
        {
          employmentId: fixture.employmentId,
          targetOrganizationId: fixture.targetOrganizationId,
          typeCode: OrganizationResponsibilityTypeCode.Head,
          status: OrganizationResponsibilityAssignmentStatus.Enable,
          startTime: fixture.now,
        },
        {
          employmentId: fixture.secondEmploymentId,
          targetOrganizationId: fixture.targetOrganizationId,
          typeCode: OrganizationResponsibilityTypeCode.Supervising,
          status: OrganizationResponsibilityAssignmentStatus.Pause,
          startTime: fixture.now,
        },
        {
          employmentId: fixture.employmentId,
          targetOrganizationId: fixture.targetOrganizationId,
          typeCode: OrganizationResponsibilityTypeCode.Supervising,
          status: OrganizationResponsibilityAssignmentStatus.Disable,
          startTime: fixture.now,
          endTime: new Date("2026-08-20T01:00:00.000Z"),
        },
      ])
      .returning({ id: organizationResponsibilityAssignments.id });
    const service = fullAdminReads();

    const globalDetail = await service.detailAssignment({ id: ended!.id });
    expect(globalDetail).toMatchObject({
      id: ended!.id,
      status: OrganizationResponsibilityAssignmentStatus.Disable,
      targetOrganization: { orgCode: "TARGET" },
    });

    const open = await service.searchAssignments({
      lifecycle: "open",
      limit: 20,
    });
    expect(open.items.map((item) => item.id)).toEqual([paused!.id, head!.id]);
    expect(open.items.map((item) => item.status)).toEqual([
      OrganizationResponsibilityAssignmentStatus.Pause,
      OrganizationResponsibilityAssignmentStatus.Enable,
    ]);

    const endedPage = await service.searchAssignments({
      lifecycle: "ended",
      limit: 1,
    });
    expect(endedPage.items.map((item) => item.id)).toEqual([ended!.id]);
    expect(endedPage.nextCursor).toBeNull();

    const holderHistory = await service.searchAssignments({
      employmentId: fixture.employmentId,
      lifecycle: "all",
      limit: 20,
    });
    expect(holderHistory.items.map((item) => item.id)).toEqual([ended!.id, head!.id]);

    const supervising = await service.searchAssignments({
      targetOrganizationCode: "TARGET",
      typeCode: OrganizationResponsibilityTypeCode.Supervising,
      lifecycle: "all",
      limit: 1,
    });
    expect(supervising.items.map((item) => item.id)).toEqual([ended!.id]);
    expect(supervising.nextCursor).toBe(String(ended!.id));
    const next = await service.searchAssignments({
      targetOrganizationCode: "TARGET",
      typeCode: OrganizationResponsibilityTypeCode.Supervising,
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
      userId: outsideHolder!.id,
      orgId: outsideRoot.id,
      posId: outsidePosition!.id,
      status: EmploymentStatus.Enable,
      startTime: "2026-08-20",
    });
    const [visibleCrossRoot, holderOnly, targetOnly, visibleHead, outside, ended] = await getHarness()
      .db.insert(organizationResponsibilityAssignments)
      .values([
        {
          employmentId: fixture.employmentId,
          targetOrganizationId: fixture.targetOrganizationId,
          typeCode: OrganizationResponsibilityTypeCode.Supervising,
          status: OrganizationResponsibilityAssignmentStatus.Enable,
          startTime: fixture.now,
        },
        {
          employmentId: fixture.employmentId,
          targetOrganizationId: outsideRoot.id,
          typeCode: OrganizationResponsibilityTypeCode.Supervising,
          status: OrganizationResponsibilityAssignmentStatus.Enable,
          startTime: fixture.now,
        },
        {
          employmentId: outsideEmployment.id,
          targetOrganizationId: fixture.targetOrganizationId,
          typeCode: OrganizationResponsibilityTypeCode.Supervising,
          status: OrganizationResponsibilityAssignmentStatus.Enable,
          startTime: fixture.now,
        },
        {
          employmentId: fixture.employmentId,
          targetOrganizationId: fixture.targetOrganizationId,
          typeCode: OrganizationResponsibilityTypeCode.Head,
          status: OrganizationResponsibilityAssignmentStatus.Enable,
          startTime: fixture.now,
        },
        {
          employmentId: outsideEmployment.id,
          targetOrganizationId: outsideRoot.id,
          typeCode: OrganizationResponsibilityTypeCode.Supervising,
          status: OrganizationResponsibilityAssignmentStatus.Enable,
          startTime: fixture.now,
        },
        {
          employmentId: fixture.employmentId,
          targetOrganizationId: fixture.targetOrganizationId,
          typeCode: OrganizationResponsibilityTypeCode.Supervising,
          status: OrganizationResponsibilityAssignmentStatus.Disable,
          startTime: fixture.now,
          endTime: new Date("2026-08-20T01:00:00.000Z"),
        },
      ])
      .returning({ id: organizationResponsibilityAssignments.id });
    const service = responsibilityReads();
    const authorization = await createHrOrganizationResponsibilityAuthorization([
      fixture.holderOrganizationId,
      fixture.targetOrganizationId,
    ]);

    const firstPage = await service.searchAssignments(
      {
        lifecycle: "open",
        limit: 1,
      },
      authorization,
    );
    expect(firstPage.items.map((item) => item.id)).toEqual([visibleHead!.id]);
    expect(firstPage.items[0]!.allowedActions).toEqual({
      pause: { allowed: true, reason: null },
      resume: {
        allowed: false,
        reason: "RESOURCE_STATE_NOT_ACTIONABLE",
      },
      end: { allowed: true, reason: null },
    });
    expect(firstPage.nextCursor).toBe(String(visibleHead!.id));

    const secondPage = await service.searchAssignments(
      {
        lifecycle: "open",
        cursor: firstPage.nextCursor!,
        limit: 1,
      },
      authorization,
    );
    expect(secondPage.items.map((item) => item.id)).toEqual([visibleCrossRoot!.id]);
    expect(secondPage.nextCursor).toBeNull();

    const numberedPage = await service.searchAssignments(
      {
        lifecycle: "open",
        limit: 20,
        pageNum: 2,
        pageSize: 1,
      },
      authorization,
    );
    expect(numberedPage.total).toBe(2);
    expect(numberedPage.items.map((item) => item.id)).toEqual([visibleCrossRoot!.id]);
    const emptyPage = await service.searchAssignments(
      {
        lifecycle: "open",
        limit: 20,
        pageNum: 3,
        pageSize: 1,
      },
      authorization,
    );
    expect(emptyPage).toEqual({ items: [], total: 2, nextCursor: null });
    const filteredPage = await service.searchAssignments(
      {
        targetOrganizationCode: "TARGET",
        employmentId: fixture.employmentId,
        typeCode: OrganizationResponsibilityTypeCode.Head,
        lifecycle: "all",
        limit: 20,
        pageNum: 1,
        pageSize: 10,
      },
      authorization,
    );
    expect(filteredPage.total).toBe(1);
    expect(filteredPage.items.map((item) => item.id)).toEqual([visibleHead!.id]);

    const targetList = await service.listAssignments(
      {
        orgCode: "TARGET",
        lifecycle: "open",
        limit: 20,
      },
      authorization,
    );
    expect(targetList.items.map((item) => item.id)).toEqual([visibleHead!.id, visibleCrossRoot!.id]);
    const narrowed = await service.searchAssignments(
      {
        targetOrganizationCode: "TARGET",
        employmentId: fixture.employmentId,
        typeCode: OrganizationResponsibilityTypeCode.Head,
        lifecycle: "all",
        limit: 20,
      },
      authorization,
    );
    expect(narrowed.items.map((item) => item.id)).toEqual([visibleHead!.id]);

    const outOfScopeTarget = await service.listAssignments(
      {
        orgCode: "HOLDER_ROOT",
        lifecycle: "all",
        limit: 20,
      },
      authorization,
    );
    expect(outOfScopeTarget.items).toEqual([]);
    const outOfScopeEmployment = await service.searchAssignments(
      {
        employmentId: outsideEmployment.id,
        lifecycle: "all",
        limit: 20,
      },
      authorization,
    );
    expect(outOfScopeEmployment.items).toEqual([]);

    const endedPage = await service.searchAssignments(
      {
        lifecycle: "ended",
        limit: 20,
      },
      authorization,
    );
    expect(endedPage.items.map((item) => item.id)).toEqual([ended!.id]);
    const visibleDetail = await service.detailAssignment({ id: ended!.id }, authorization);
    expect(visibleDetail.id).toBe(ended!.id);

    const [orphanTarget] = await getHarness()
      .db.insert(organizations)
      .values({
        orgCode: "ORPHAN_TARGET",
        orgName: "Orphan Target",
        path: "/pending",
        level: OrganizationLevel.One,
        orgType: OrganizationType.Department,
        status: OrganizationStatus.Enable,
      })
      .returning();
    await getHarness()
      .db.update(organizations)
      .set({ path: `/${orphanTarget!.id}` })
      .where(eq(organizations.id, orphanTarget!.id));
    await getHarness().db.insert(organizationClosures).values({
      ancestorId: orphanTarget!.id,
      descendantId: orphanTarget!.id,
      depth: 0,
    });
    await getHarness().db.insert(organizationResponsibilityAssignments).values({
      employmentId: outsideEmployment.id,
      targetOrganizationId: orphanTarget!.id,
      typeCode: OrganizationResponsibilityTypeCode.Supervising,
      status: OrganizationResponsibilityAssignmentStatus.Enable,
      startTime: fixture.now,
    });
    await getHarness().db.delete(organizations).where(eq(organizations.id, orphanTarget!.id));
    const visibleTargetDespiteHiddenOrphan = await service.listAssignments(
      {
        orgCode: "TARGET",
        lifecycle: "open",
        limit: 20,
      },
      authorization,
    );
    expect(visibleTargetDespiteHiddenOrphan.items.map((item) => item.id)).toEqual([
      visibleHead!.id,
      visibleCrossRoot!.id,
    ]);

    for (const hiddenId of [holderOnly!.id, targetOnly!.id, outside!.id]) {
      const failure = await captureRejection(service.detailAssignment({ id: hiddenId }, authorization));
      expect(failure).toBeInstanceOf(OrganizationResponsibilityAssignmentNotFoundError);
    }

    const reducedAuthorization = await createHrOrganizationResponsibilityAuthorization([fixture.holderOrganizationId]);
    const afterScopeLoss = await service.searchAssignments(
      {
        lifecycle: "all",
        limit: 20,
      },
      reducedAuthorization,
    );
    expect(afterScopeLoss.items).toEqual([]);
    const scopeLossDetailFailure = await captureRejection(
      service.detailAssignment({ id: ended!.id }, reducedAuthorization),
    );
    expect(scopeLossDetailFailure).toBeInstanceOf(OrganizationResponsibilityAssignmentNotFoundError);
  });

  test("reads Ended target history after formal End and legal target deletion", async () => {
    const fixture = await seedScenario();
    const producer = mockRebuildQueue();
    const created = await createHeadAssignment(fixture, producer);
    const endedAt = new Date(fixture.now.getTime() + 1_000);
    await createLifecycleUseCase(endedAt, producer).execute({ id: created.result.id, command: "end" });
    const repositories = createAdminApiRepositories(getHarness().db);
    const organizationService = createHistoryParentCommands(fixture, endedAt, producer).organization;
    await organizationService.updateOrganization("TARGET", { orgName: "Renamed Target" });
    const deleted = await organizationService.deleteOrganization("TARGET");
    expect(deleted).toEqual({ changed: true, result: null });
    const service = fullAdminReads();
    const detail = await service.detailAssignment({ id: created.result.id });
    expect(OrganizationResponsibilityAssignmentViewSchema.parse(detail)).toEqual(detail);
    expect(detail).toMatchObject({
      id: created.result.id,
      status: OrganizationResponsibilityAssignmentStatus.Disable,
      endTime: endedAt.toISOString(),
      targetOrganization: { orgName: "Renamed Target", isDelete: true },
      allowedActions: { pause: { allowed: false }, resume: { allowed: false }, end: { allowed: false } },
    });
    for (const lifecycle of ["ended", "all"] as const) {
      const targetPage = await service.listAssignments({ orgCode: "TARGET", lifecycle, limit: 20 });
      const globalPage = await service.searchAssignments({ lifecycle, pageNum: 1, pageSize: 1, limit: 20 });
      expect(targetPage.items).toEqual([detail]);
      expect(globalPage).toMatchObject({ items: [detail], total: 1, nextCursor: null });
    }
  });

  for (const deletedRelation of ["user", "position", "organization"] as const) {
    test(`reads Ended history after formal Employment End and legal holder ${deletedRelation} deletion`, async () => {
      const fixture = await seedScenario();
      const producer = mockRebuildQueue();
      const created = await createHeadAssignment(fixture, producer);
      const second = await createUseCase(fixture.now, producer).execute({
        employmentId: fixture.secondEmploymentId,
        targetOrganizationCode: "TARGET",
        typeCode: OrganizationResponsibilityTypeCode.Supervising,
      });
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
      const service = fullAdminReads();
      const detail = await service.detailAssignment({ id: created.result.id });
      expect(detail).toMatchObject({
        status: OrganizationResponsibilityAssignmentStatus.Disable,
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
            {
              lifecycle: "ended",
              pageNum: 1,
              pageSize: 10,
              limit: 20,
            },
            authorization,
          );
          if (organizationIds.length === 2) {
            expect(page.items.map((item) => item.id)).toEqual([second.result.id, created.result.id]);
            const scopedDetail = await scopedService.detailAssignment({ id: created.result.id }, authorization);
            expect(scopedDetail).toEqual(detail);
          } else {
            expect(page).toEqual({ items: [], total: 0, nextCursor: null });
            const failure = await captureRejection(
              scopedService.detailAssignment({ id: created.result.id }, authorization),
            );
            expect(failure).toBeInstanceOf(OrganizationResponsibilityAssignmentNotFoundError);
          }
        }
      }
      const secondDetail = await service.detailAssignment({ id: second.result.id });
      for (const lifecycle of ["ended", "all"] as const) {
        const targetPage = await service.listAssignments({ orgCode: "TARGET", lifecycle, limit: 20 });
        expect(targetPage.items).toEqual([secondDetail, detail]);
        const firstPage = await service.searchAssignments({ lifecycle, pageNum: 1, pageSize: 1, limit: 20 });
        const secondPage = await service.searchAssignments({ lifecycle, pageNum: 2, pageSize: 1, limit: 20 });
        expect(firstPage).toEqual({ items: [secondDetail], total: 2, nextCursor: null });
        expect(secondPage).toEqual({ items: [detail], total: 2, nextCursor: null });
      }
      if (deletedRelation === "organization") {
        await commands.organization.deleteOrganization("HOLDER_ROOT");
        const ancestorHistory = await service.detailAssignment({ id: created.result.id });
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
      const fixture = await seedScenario();
      const producer = mockRebuildQueue();
      // Both endpoints are children of the actor's scope root; the actor's own Employment remains open.
      await getHarness()
        .db.update(organizations)
        .set({
          parentId: fixture.holderRootOrganizationId,
          level: OrganizationLevel.Two,
          path: `/${fixture.holderRootOrganizationId}/${fixture.targetOrganizationId}`,
        })
        .where(eq(organizations.id, fixture.targetOrganizationId));
      await getHarness().db.insert(organizationClosures).values({
        ancestorId: fixture.holderRootOrganizationId,
        descendantId: fixture.targetOrganizationId,
        depth: 1,
      });
      const db = getHarness().db;
      const actor = await seedHrActor(db, [fixture.holderRootOrganizationId]);
      const policy = createAdminAuthorizationPolicy({
        logger: { warn: mock() },
        hrAdministrationScopeResolver: createTestHrScopeResolver(db),
      });
      const getAuthorization = () => policy.getOrganizationResponsibilityAuthorization(actor);
      const service = responsibilityReads();
      const created = await createHeadAssignment(fixture, producer);
      const commands = createHistoryParentCommands(fixture, new Date(fixture.now.getTime() + 1_000), producer);
      await commands.endEmployment.execute({ employmentId: fixture.employmentId });
      await commands.endEmployment.execute({ employmentId: fixture.secondEmploymentId });
      const before = await service.detailAssignment({ id: created.result.id }, await getAuthorization());
      expect(before.status).toBe(OrganizationResponsibilityAssignmentStatus.Disable);
      await commands.organization.deleteOrganization(deletedEndpoint === "holder" ? "HOLDER" : "TARGET");
      const currentAuthorization = await getAuthorization();
      const page = await service.searchAssignments(
        {
          lifecycle: "all",
          pageNum: 1,
          pageSize: 20,
          limit: 20,
        },
        currentAuthorization,
      );
      const targetPage = await service.listAssignments(
        {
          orgCode: "TARGET",
          lifecycle: "ended",
          limit: 20,
        },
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
        await expectAssignmentReadsToFailClosed(fullAdminReads(tx), id, `has no valid ${relation}`);
      });
    }

    for (const [relation, ancestorId, descendantId] of [
      ["holder", fixture.holderRootOrganizationId, fixture.holderOrganizationId],
      ["target", fixture.targetOrganizationId, fixture.targetOrganizationId],
    ] as const) {
      await runInRollback(db, async (tx) => {
        await damagedPath(tx, ancestorId, descendantId);
        await expectAssignmentReadsToFailClosed(fullAdminReads(tx), id, `has no valid ${relation} Organization path`);
      });
    }

    await createLifecycleUseCase(fixture.now, producer).execute({ id, command: "pause" });
    for (const [relation, corrupt] of deletedRelations) {
      await runInRollback(db, async (tx) => {
        await corrupt(tx);
        await expectAssignmentReadsToFailClosed(fullAdminReads(tx), id, `has no valid ${relation}`);
      });
    }
  });

  test("isolates a missing target Organization to reads that select the Assignment", async () => {
    const fixture = await seedScenario();
    const producer = mockRebuildQueue();
    const create = createUseCase(fixture.now, producer);
    const orphan = await create.execute({
      employmentId: fixture.employmentId,
      targetOrganizationCode: "TARGET",
      typeCode: OrganizationResponsibilityTypeCode.Head,
    });
    const healthy = await create.execute({
      employmentId: fixture.employmentId,
      targetOrganizationCode: "HOLDER",
      typeCode: OrganizationResponsibilityTypeCode.Head,
    });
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
      const failure = await captureRejection(read());
      expect(failure).toMatchObject({
        message: expect.stringContaining(`assignment ${orphan.result.id} has no valid target Organization`),
      });
    }
    const hr = await createHrOrganizationResponsibilityAuthorization([
      fixture.holderOrganizationId,
      fixture.targetOrganizationId,
    ]);
    const hidden = await captureRejection(service.detailAssignment({ id: orphan.result.id }, hr));
    expect(hidden).toBeInstanceOf(OrganizationResponsibilityAssignmentNotFoundError);
  });

  test("validates the selected page including the cursor lookahead row", async () => {
    const fixture = await seedScenario();
    const create = createUseCase(fixture.now, mockRebuildQueue());
    const damaged = await create.execute({
      employmentId: fixture.secondEmploymentId,
      targetOrganizationCode: "TARGET",
      typeCode: OrganizationResponsibilityTypeCode.Supervising,
    });
    const healthy = await create.execute({
      employmentId: fixture.employmentId,
      targetOrganizationCode: "TARGET",
      typeCode: OrganizationResponsibilityTypeCode.Head,
    });
    await getHarness()
      .db.update(employments)
      .set({ status: EmploymentStatus.Pending })
      .where(eq(employments.id, fixture.secondEmploymentId));
    const service = fullAdminReads();

    const numberedPage = await service.listAssignments({ orgCode: "TARGET", limit: 1, pageNum: 1, pageSize: 1 });
    const detail = await service.detailAssignment({ id: healthy.result.id });
    expect(numberedPage).toEqual({ items: [detail], total: 2, nextCursor: null });

    const cursorFailure = await captureRejection(service.listAssignments({ orgCode: "TARGET", limit: 1 }));
    expect(cursorFailure).toMatchObject({
      message: expect.stringContaining(`assignment ${damaged.result.id} parent lifecycle is invalid`),
    });
  });

  test("fails stable-ID detail closed when an Ended Assignment target reference is missing", async () => {
    const fixture = await seedScenario();
    const producer = mockRebuildQueue();
    const created = await createHeadAssignment(fixture, producer);
    await getHarness()
      .db.update(organizationResponsibilityAssignments)
      .set({
        status: OrganizationResponsibilityAssignmentStatus.Disable,
        endTime: new Date(fixture.now.getTime() + 1_000),
      })
      .where(eq(organizationResponsibilityAssignments.id, created.result.id));
    await getHarness().db.delete(organizations).where(eq(organizations.id, fixture.targetOrganizationId));
    const service = fullAdminReads();

    const caught = await captureRejection(service.detailAssignment({ orgCode: "TARGET", id: created.result.id }));
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("has no valid target Organization");
  });

  test("fails list and detail closed when an Open Assignment drifts from parent lifecycle", async () => {
    const fixture = await seedScenario();
    const producer = mockRebuildQueue();
    const created = await createHeadAssignment(fixture, producer);
    const service = fullAdminReads();

    await getHarness()
      .db.update(employments)
      .set({ status: EmploymentStatus.Pending })
      .where(eq(employments.id, fixture.employmentId));
    await expectAssignmentReadsToFailClosed(service, created.result.id, "parent lifecycle is invalid");

    await getHarness()
      .db.update(employments)
      .set({ status: EmploymentStatus.Enable })
      .where(eq(employments.id, fixture.employmentId));
    await getHarness()
      .db.update(organizations)
      .set({ status: OrganizationStatus.Pause })
      .where(eq(organizations.id, fixture.targetOrganizationId));
    await expectAssignmentReadsToFailClosed(service, created.result.id, "parent lifecycle is invalid");
  });

  for (const scope of ["full", "hr"] as const) {
    for (const typeCode of [OrganizationResponsibilityTypeCode.Head, OrganizationResponsibilityTypeCode.Supervising]) {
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
          {
            employmentId: fixture.employmentId,
            targetOrganizationCode: "TARGET",
            typeCode,
          },
          { authorization },
        );
        const second = command.execute(
          {
            employmentId:
              typeCode === OrganizationResponsibilityTypeCode.Head ? fixture.secondEmploymentId : fixture.employmentId,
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
          typeCode === OrganizationResponsibilityTypeCode.Supervising
            ? OrganizationResponsibilityAssignmentDuplicateOpenError
            : scope === "hr"
              ? OrganizationResponsibilityAssignmentUnmanageableConflictError
              : OrganizationResponsibilityAssignmentCardinalityConflictError,
        );
        expect(rejection.reason).toMatchObject({ httpStatus: 409 });
        expect(JSON.stringify(rejection.reason)).not.toContain("constraint");
        const assignments = await getHarness().db.select().from(organizationResponsibilityAssignments);
        const audits = await getHarness().db.select().from(auditLogs);
        const dirty = await getHarness().db.select().from(userDocumentRebuildStates);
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
  service: ReturnType<typeof fullAdminReads>,
  assignmentId: number,
  expectedMessage: string,
) {
  for (const read of [
    () => service.listAssignments({ orgCode: "TARGET", limit: 20 }),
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
  db: DbClient = getHarness().db,
) {
  return createDocumentCommandUnitOfWork({
    sourceDb: getHarness().db,
    db,
    clock: { nowDate: () => now },
    enqueueRebuildJobs,
    warn,
  });
}

function mockRebuildQueue() {
  return mock(async () => ({ enqueued: 1, jobIds: ["job-1"] }));
}

function createHeadAssignment(
  fixture: Awaited<ReturnType<typeof seedScenario>>,
  producer: Parameters<typeof createUserDocumentSourceConsumer>[1],
) {
  return createUseCase(fixture.now, producer).execute({
    employmentId: fixture.employmentId,
    targetOrganizationCode: "TARGET",
    typeCode: OrganizationResponsibilityTypeCode.Head,
  });
}

function responsibilityReads(db: DbClient = getHarness().db) {
  return createOrganizationResponsibilityService({
    repository: createAdminApiRepositories(db).organizationResponsibility,
  });
}

function fullAdminReads(db?: DbClient) {
  const service = responsibilityReads(db);
  return {
    listAssignments: (input: Parameters<typeof service.listAssignments>[0]) =>
      service.listAssignments(input, testFullOrganizationResponsibilityAuthorization),
    searchAssignments: (input: Parameters<typeof service.searchAssignments>[0]) =>
      service.searchAssignments(input, testFullOrganizationResponsibilityAuthorization),
    detailAssignment: (input: Parameters<typeof service.detailAssignment>[0]) =>
      service.detailAssignment(input, testFullOrganizationResponsibilityAuthorization),
  };
}

async function createHrOrganizationResponsibilityAuthorization(organizationIds: readonly number[]) {
  const db = getHarness().db;
  const roots = organizationIds.length ? organizationIds : [(await seedOrganization(db)).id];
  return await createAdminAuthorizationPolicy({
    logger: { warn: mock() },
    hrAdministrationScopeResolver: createTestHrScopeResolver(db),
  }).getOrganizationResponsibilityAuthorization(await seedHrActor(db, roots));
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
  return createCreateOrganizationResponsibilityAssignmentUseCase({
    clock: { nowDate: () => now },
    uow: mapUnitOfWork(unitOfWork, (tx) => ({
      assignmentStore: {
        ...tx.repositories.organizationResponsibility,
        createAssignmentRecord: async (input, readScope) => {
          await beforeInsert?.();
          return await tx.repositories.organizationResponsibility.createAssignmentRecord(input, readScope);
        },
      },
      auditLogWriter: tx.auditService,
      employmentReader: tx.repositories.organizationResponsibility,
      organizationReader: tx.repositories.organizationResponsibility,
      userDocumentInvalidation: tx.userDocumentInvalidation,
    })),
  });
}

function createLifecycleUseCase(
  now: Date,
  enqueueRebuildJobs: Parameters<typeof createUserDocumentSourceConsumer>[1],
  warn = mock(() => undefined),
  db: DbClient = getHarness().db,
) {
  return withTestFullOrganizationResponsibilityAuthorization(
    createRawLifecycleUseCase(now, enqueueRebuildJobs, warn, db),
  );
}

function createRawLifecycleUseCase(
  now: Date,
  enqueueRebuildJobs: Parameters<typeof createUserDocumentSourceConsumer>[1],
  warn = mock(() => undefined),
  db: DbClient = getHarness().db,
) {
  const unitOfWork = createUnitOfWork(now, enqueueRebuildJobs, warn, db);
  return createManageOrganizationResponsibilityAssignmentLifecycleUseCase({
    clock: { nowDate: () => now },
    uow: mapUnitOfWork(unitOfWork, (tx) => ({
      assignmentStore: tx.repositories.organizationResponsibility,
      auditLogWriter: tx.auditService,
      userDocumentInvalidation: tx.userDocumentInvalidation,
    })),
  });
}

function createEmploymentAvailabilityUseCase(
  now: Date,
  enqueueRebuildJobs: Parameters<typeof createUserDocumentSourceConsumer>[1],
) {
  const unitOfWork = createUnitOfWork(now, enqueueRebuildJobs);
  return createChangeEmploymentAvailabilityUseCase({
    clock: { nowDate: () => now },
    uow: mapUnitOfWork(unitOfWork, (tx) => ({
      employmentStore: tx.repositories.employment,
      organizationReader: tx.repositories.organization,
      auditLogWriter: tx.auditService,
      responsibilityParentLifecycle: tx.responsibilityParentLifecycle,
      userDocumentInvalidation: tx.userDocumentInvalidation,
    })),
  });
}

function createPostgresSubjectAccessLifecycle(subjectIdentifier: string, now: Date) {
  const random = { uuid: randomUUID };
  const barrier = createSubjectAccessBarrier({
    clock: { nowDate: () => now },
    random,
    store: createInMemorySubjectAccessStore([
      {
        version: 1,
        subjectIdentifier,
        state: "enabled",
        transitionId: "20000000-0000-4000-8000-000000000001",
        updatedAt: now.toISOString(),
      },
    ]),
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
  return await createAdminAuthorizationPolicy({
    logger: { warn: mock() },
    hrAdministrationScopeResolver: createTestHrScopeResolver(db),
  }).getUserAuthorization(await seedHrActor(db, [fixture.holderRootOrganizationId]));
}

async function seedScenario() {
  const { db } = getHarness();
  const now = new Date("2026-08-20T00:00:00.000Z");
  const [user, secondUser] = await db
    .insert(users)
    .values([
      { username: "holder", name: "Holder", userType: UserType.Formal },
      { username: "second-holder", name: "Second Holder", userType: UserType.Formal },
    ])
    .returning();
  const holderTree = await seedOrgTree(db, {
    orgCode: "HOLDER_ROOT",
    orgName: "Holder Root Organization",
    children: [{ orgCode: "HOLDER", orgName: "Holder Organization" }],
  });
  const holder = holderTree.children[0]!.organization;
  const target = await seedOrganization(db, { orgCode: "TARGET", orgName: "Target Organization" });
  const [position, secondPosition] = await db
    .insert(positions)
    .values([
      { posCode: "POSITION", posName: "Position", status: PositionStatus.Enable },
      { posCode: "SECOND", posName: "Second Position", status: PositionStatus.Enable },
    ])
    .returning();
  const [employment, secondEmployment] = await db
    .insert(employments)
    .values(
      [
        [user!.id, position!.id],
        [secondUser!.id, secondPosition!.id],
      ].map(([userId, posId]) => ({
        userId: userId!,
        posId: posId!,
        orgId: holder.id,
        status: EmploymentStatus.Enable,
        startTime: "2026-08-19",
      })),
    )
    .returning();
  return {
    now,
    userId: user!.id,
    subjectIdentifier: user!.subjectIdentifier,
    secondUserId: secondUser!.id,
    employmentId: employment!.id,
    secondEmploymentId: secondEmployment!.id,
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
    endEmployment: createEndEmploymentUseCase({
      clock: { nowDate: () => now },
      uow: mapUnitOfWork(uow, (tx) => ({
        auditLogWriter: tx.auditService,
        employmentStore: tx.repositories.employment,
        responsibilityParentLifecycle: tx.responsibilityParentLifecycle,
        userDocumentInvalidation: tx.userDocumentInvalidation,
      })),
    }),
    organization: createOrganizationService({
      organizationRepository: repositories.organization,
      customAttributeDefinitions: repositories.customAttribute,
      responsibilityReader: repositories.organizationResponsibility,
      uow: mapUnitOfWork(uow, (tx) => ({
        auditService: tx.auditService,
        responsibilityParentLifecycle: tx.responsibilityParentLifecycle,
        organizationDocumentInvalidation: tx.organizationDocumentInvalidation,
        userDocumentInvalidation: tx.userDocumentInvalidation,
        organizationRepository: tx.repositories.organization,
        customAttributeDefinitions: tx.repositories.customAttribute,
      })),
    }),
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
