import { beforeEach, describe, expect, mock, test } from "bun:test";
import { createRoleAssignmentResolver } from "@backend/directory/assignment-resolution/role-assignment";
import type { DbClient } from "@backend/platform/db";
import { organizationResponsibilityAssignments } from "@backend/platform/db/schema/public";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedEmployment, seedOrganization, seedPosition, seedUser } from "@backend/platform/db/testing/seed";
import { createAdminApiRepositories } from "@backend/surfaces/admin/composition/repositories";
import { createAdminApiUseCases } from "@backend/surfaces/admin/composition/use-cases";
import type { AdminEmploymentAuthorization } from "@backend/surfaces/admin/services/admin-authorization/admin-employment-authorization.type";
import {
  EmploymentAlreadyExistsError,
  EmploymentNotFoundError,
} from "@backend/surfaces/admin/services/employment/contracts";
import { createEmploymentService } from "@backend/surfaces/admin/services/employment/employment.service";
import {
  EmploymentStatus,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationResponsibilityTypeCode,
  OrganizationStatus,
  OrganizationType,
  PositionStatus,
  UserStatus,
  UserType,
} from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import {
  createDocumentCommandUnitOfWork,
  createTestAdminPolicy,
  createTestEndEmployment,
  grantAdminRoleToEmployment,
  seedHrActor,
} from "../support/admin-harness";

let seeded: Awaited<ReturnType<typeof seedEmploymentGraph>>;

const getPg = useDrizzlePostgresTestHarness();
beforeEach(async () => {
  seeded = await seedEmploymentGraph(getPg().db);
});

describe("HR Employment administration scope", () => {
  test("filters assigned Organization before pagination and supports explicit ended history", async () => {
    const { service } = createSubject();
    const authorization = await scopedAuthorization();

    const pending = await seedEmployment(getPg().db, {
      ...employment(seeded.candidateUserId, seeded.globalPositionId, seeded.inScopeOrgId, EmploymentStatus.Pending),
      startTime: "2090-01-01",
    });
    const firstPage = await service.searchEmploymentsFuzzyForAdmin(query(1, 1), authorization);
    const secondPage = await service.searchEmploymentsFuzzyForAdmin(query(2, 1), authorization);
    const thirdPage = await service.searchEmploymentsFuzzyForAdmin(query(3, 1), authorization);
    const ended = await service.searchEmploymentsFuzzyForAdmin(query(1, 10, [EmploymentStatus.Disable]), authorization);
    const detail = await service.getEmploymentDetailByIdForAdmin(seeded.inScopeEnabledId, authorization);

    expect(firstPage).toMatchObject({ total: 3, pages: 3, pageNum: 1 });
    expect(secondPage).toMatchObject({ total: 3, pages: 3, pageNum: 2 });
    expect([firstPage.result[0]?.id, secondPage.result[0]?.id, thirdPage.result[0]?.id].sort()).toEqual(
      [seeded.inScopeEnabledId, seeded.inScopePausedId, pending.id].sort(),
    );
    expect(ended).toMatchObject({
      total: 1,
      result: [{ id: seeded.inScopeEndedId }],
    });
    expect(detail.id).toBe(seeded.inScopeEnabledId);

    for (const id of [seeded.outOfScopeId, seeded.tombstoneId]) {
      const failure = await captureRejection(service.getEmploymentDetailByIdForAdmin(id, authorization));
      expect(failure).toBeInstanceOf(EmploymentNotFoundError);
    }
  });

  test("commits scoped description and creation while denied and duplicate mutations write nothing", async () => {
    const { updateEmployment, createEmployment } = createSubject();
    const authorization = await scopedAuthorization();

    const updated = await updateEmployment.execute(
      { employmentId: seeded.inScopeEnabledId, description: "HR approved" },
      { authorization },
    );
    expect(updated).toEqual({ changed: true, result: null });
    const updatedRows = await getPg().db.query.employments.findMany({
      columns: { description: true },
      where: { id: seeded.inScopeEnabledId },
    });
    expect(updatedRows).toEqual([{ description: "HR approved" }]);

    const deniedUpdate = await captureRejection(
      updateEmployment.execute({ employmentId: seeded.outOfScopeId, description: "forbidden" }, { authorization }),
    );
    expect(deniedUpdate).toBeInstanceOf(EmploymentNotFoundError);
    const outOfScopeRows = await getPg().db.query.employments.findMany({
      columns: { description: true },
      where: { id: seeded.outOfScopeId },
    });
    expect(outOfScopeRows).toEqual([{ description: "outside" }]);

    const created = await createEmployment.execute(
      {
        username: "candidate",
        orgCode: "IN",
        posCode: "GLOBAL",
        description: "created by HR",
      },
      { authorization },
    );
    const createdRows = await getPg().db.query.employments.findMany({
      columns: { orgId: true, description: true },
      where: { id: created.result.id },
    });
    expect(createdRows).toEqual([
      {
        orgId: seeded.inScopeOrgId,
        description: "created by HR",
      },
    ]);

    const deniedCreate = await captureRejection(
      createEmployment.execute(
        {
          username: "outside-candidate",
          orgCode: "OUT",
          posCode: "GLOBAL",
        },
        { authorization },
      ),
    );
    expect(deniedCreate).toBeInstanceOf(EmploymentNotFoundError);
    const deniedCreateRows = await getPg().db.query.employments.findMany({
      columns: { id: true },
      where: { userId: seeded.outsideCandidateUserId },
    });
    expect(deniedCreateRows).toEqual([]);

    const duplicate = await captureRejection(
      createEmployment.execute(
        {
          username: "candidate",
          orgCode: "IN",
          posCode: "GLOBAL",
        },
        { authorization },
      ),
    );
    expect(duplicate).toBeInstanceOf(EmploymentAlreadyExistsError);
    const candidateRows = await getPg().db.query.employments.findMany({
      columns: { id: true },
      where: { userId: seeded.candidateUserId },
    });
    expect(candidateRows).toHaveLength(1);
  });

  test("atomically executes scoped lifecycle commands and cascades responsibilities outside HR scope", async () => {
    const { changeEmploymentAvailability, endEmployment } = createSubject();
    const denyMutation = mock(() => {
      throw new EmploymentNotFoundError();
    });
    const authorization = await scopedAuthorization(denyMutation);
    await getPg()
      .db.insert(organizationResponsibilityAssignments)
      .values([
        {
          employmentId: seeded.inScopeEnabledId,
          targetOrganizationId: seeded.outOfScopeOrgId,
          typeCode: OrganizationResponsibilityTypeCode.Head,
          status: OrganizationResponsibilityAssignmentStatus.Enable,
          startTime: new Date("2026-01-01T00:00:00Z"),
        },
        {
          employmentId: seeded.inScopePausedId,
          targetOrganizationId: seeded.outOfScopeOrgId,
          typeCode: OrganizationResponsibilityTypeCode.Supervising,
          status: OrganizationResponsibilityAssignmentStatus.Pause,
          startTime: new Date("2026-01-01T00:00:00Z"),
        },
        {
          employmentId: seeded.outOfScopeId,
          targetOrganizationId: seeded.inScopeOrgId,
          typeCode: OrganizationResponsibilityTypeCode.Head,
          status: OrganizationResponsibilityAssignmentStatus.Enable,
          startTime: new Date("2026-01-01T00:00:00Z"),
        },
      ]);

    for (const [callIndex, employmentId] of [
      [1, seeded.outOfScopeId],
      [2, seeded.tombstoneId],
    ] as const) {
      const failure = await captureRejection(
        changeEmploymentAvailability.execute({ command: "pause", employmentId }, { authorization }),
      );
      expect(failure).toBeInstanceOf(EmploymentNotFoundError);
      expect(denyMutation).toHaveBeenNthCalledWith(callIndex, {
        operationId: "admin.employment.pause",
        resourceIdentifier: employmentId,
        reason: "RESOURCE_OUT_OF_SCOPE",
        concealExistence: true,
      });
    }

    const outOfScopeFailure = await captureRejection(
      endEmployment.execute({ employmentId: seeded.outOfScopeId }, { authorization }),
    );
    expect(outOfScopeFailure).toBeInstanceOf(EmploymentNotFoundError);

    const paused = await changeEmploymentAvailability.execute(
      { command: "pause", employmentId: seeded.inScopeEnabledId },
      { authorization },
    );
    expect(paused).toEqual({ changed: true, result: null });

    const resumed = await changeEmploymentAvailability.execute(
      { command: "resume", employmentId: seeded.inScopeEnabledId, expectedAncestorOrgCode: "IN" },
      { authorization },
    );
    expect(resumed).toEqual({ changed: true, result: null });

    const ended = await endEmployment.execute({ employmentId: seeded.inScopePausedId }, { authorization });
    expect(ended).toEqual({ changed: true, result: null });

    const employmentRows = await getPg().db.query.employments.findMany({
      columns: { id: true, status: true },
      where: { orgId: seeded.inScopeOrgId },
    });
    expect(employmentRows).toEqual(
      expect.arrayContaining([
        { id: seeded.inScopeEnabledId, status: EmploymentStatus.Enable },
        { id: seeded.inScopePausedId, status: EmploymentStatus.Disable },
      ]),
    );
    expect(
      await getPg().db.query.employments.findMany({ columns: { status: true }, where: { id: seeded.outOfScopeId } }),
    ).toEqual([{ status: EmploymentStatus.Enable }]);
    const assignmentRows = await getPg().db.query.organizationResponsibilityAssignments.findMany({
      columns: { employmentId: true, status: true, targetOrganizationId: true },
    });
    expect(assignmentRows).toEqual(
      expect.arrayContaining([
        {
          employmentId: seeded.inScopeEnabledId,
          status: OrganizationResponsibilityAssignmentStatus.Pause,
          targetOrganizationId: seeded.outOfScopeOrgId,
        },
        {
          employmentId: seeded.inScopePausedId,
          status: OrganizationResponsibilityAssignmentStatus.Disable,
          targetOrganizationId: seeded.outOfScopeOrgId,
        },
        {
          employmentId: seeded.outOfScopeId,
          status: OrganizationResponsibilityAssignmentStatus.Enable,
          targetOrganizationId: seeded.inScopeOrgId,
        },
      ]),
    );
    expect(await getPg().db.query.auditLogs.findMany({ columns: { action: true } })).toEqual(
      expect.arrayContaining([
        { action: "admin.organization_responsibility_assignment.pause" },
        { action: "admin.employment.pause" },
        { action: "admin.employment.resume" },
        { action: "admin.organization_responsibility_assignment.end" },
        { action: "admin.employment.end" },
      ]),
    );
    expect(await getPg().db.query.userDocumentRebuildStates.findMany({ columns: { userId: true } })).toEqual(
      expect.arrayContaining([{ userId: seeded.inScopeEnabledUserId }, { userId: seeded.inScopePausedUserId }]),
    );
    expect(
      await getPg().db.query.userDocumentRebuildStates.findMany({
        columns: { userId: true },
        where: { userId: seeded.outOfScopeUserId },
      }),
    ).toEqual([]);
  });

  test("transfers across authorized roots while both out-of-scope directions remain no-write", async () => {
    const { transferEmployment } = createSubject();
    const { db } = getPg();
    const actor = await seedHrActor(db, [seeded.inScopeOrgId, seeded.secondScopeOrgId]);
    const authorization = await createTestAdminPolicy(db).getEmploymentAuthorization(actor);
    await getPg()
      .db.insert(organizationResponsibilityAssignments)
      .values({
        employmentId: seeded.inScopeEnabledId,
        targetOrganizationId: seeded.outOfScopeOrgId,
        typeCode: OrganizationResponsibilityTypeCode.Head,
        status: OrganizationResponsibilityAssignmentStatus.Enable,
        startTime: new Date("2026-01-01T00:00:00Z"),
      });
    const employmentFactsBeforeDenials = await getPg().db.query.employments.findMany({
      columns: { id: true, orgId: true, status: true, isPrimary: true, endTime: true },
      orderBy: { id: "asc" },
    });

    const destinationFailure = await captureRejection(
      transferEmployment.execute(
        {
          employmentId: seeded.inScopeEnabledId,
          newOrgCode: "OUT",
          expectedAncestorOrgCode: "OUT",
          newPosCode: "GLOBAL",
          isPrimary: false,
        },
        { authorization },
      ),
    );
    expect(destinationFailure).toBeInstanceOf(EmploymentNotFoundError);

    const sourceFailure = await captureRejection(
      transferEmployment.execute(
        {
          employmentId: seeded.outOfScopeId,
          newOrgCode: "IN_TWO",
          expectedAncestorOrgCode: "IN_TWO",
          newPosCode: "GLOBAL",
          isPrimary: false,
        },
        { authorization },
      ),
    );
    expect(sourceFailure).toBeInstanceOf(EmploymentNotFoundError);
    const employmentFactsAfterDenials = await getPg().db.query.employments.findMany({
      columns: { id: true, orgId: true, status: true, isPrimary: true, endTime: true },
      orderBy: { id: "asc" },
    });
    expect(employmentFactsAfterDenials).toEqual(employmentFactsBeforeDenials);
    expect(await getPg().db.query.auditLogs.findMany({ columns: { action: true } })).toEqual([]);
    expect(await getPg().db.query.userDocumentRebuildStates.findMany({ columns: { userId: true } })).toEqual([]);
    expect(
      await getPg().db.query.organizationResponsibilityAssignments.findMany({
        columns: { status: true },
        where: { employmentId: seeded.inScopeEnabledId },
      }),
    ).toEqual([{ status: OrganizationResponsibilityAssignmentStatus.Enable }]);

    const sameRootTransfer = await transferEmployment.execute(
      {
        employmentId: seeded.inScopePausedId,
        newOrgCode: "IN_CHILD",
        expectedAncestorOrgCode: "IN",
        newPosCode: "GLOBAL",
        isPrimary: false,
      },
      { authorization },
    );
    expect(
      await getPg().db.query.employments.findMany({
        columns: { id: true, orgId: true, status: true },
        where: { id: sameRootTransfer.result.id },
      }),
    ).toEqual([
      {
        id: sameRootTransfer.result.id,
        orgId: seeded.inScopeChildOrgId,
        status: EmploymentStatus.Enable,
      },
    ]);

    const transferred = await transferEmployment.execute(
      {
        employmentId: seeded.inScopeEnabledId,
        newOrgCode: "IN_TWO",
        expectedAncestorOrgCode: "IN_TWO",
        newPosCode: "GLOBAL",
        isPrimary: true,
        description: "cross-root transfer",
      },
      { authorization },
    );

    expect(
      await getPg().db.query.employments.findMany({
        columns: { id: true, orgId: true, status: true, isPrimary: true, description: true },
        where: { id: seeded.inScopeEnabledId },
      }),
    ).toEqual([
      {
        id: seeded.inScopeEnabledId,
        orgId: seeded.inScopeOrgId,
        status: EmploymentStatus.Disable,
        isPrimary: false,
        description: null,
      },
    ]);
    expect(
      await getPg().db.query.employments.findMany({
        columns: { id: true, orgId: true, posId: true, status: true, isPrimary: true, description: true },
        where: { id: transferred.result.id },
      }),
    ).toEqual([
      {
        id: transferred.result.id,
        orgId: seeded.secondScopeOrgId,
        posId: seeded.globalPositionId,
        status: EmploymentStatus.Enable,
        isPrimary: true,
        description: "cross-root transfer",
      },
    ]);
    expect(
      await getPg().db.query.organizationResponsibilityAssignments.findMany({
        columns: { status: true },
        where: { employmentId: seeded.inScopeEnabledId },
      }),
    ).toEqual([{ status: OrganizationResponsibilityAssignmentStatus.Disable }]);
    expect(await getPg().db.query.auditLogs.findMany({ columns: { action: true } })).toEqual(
      expect.arrayContaining([
        { action: "admin.organization_responsibility_assignment.end" },
        { action: "admin.employment.transfer" },
      ]),
    );
    expect(
      await getPg().db.query.userDocumentRebuildStates.findMany({
        columns: { userId: true },
        where: { userId: seeded.inScopeEnabledUserId },
      }),
    ).toEqual([{ userId: seeded.inScopeEnabledUserId }]);
  });

  test("sets and clears an in-scope Primary while keeping an out-of-scope old Primary concealed", async () => {
    const { managePrimaryEmployment } = createSubject();
    const authorization = await scopedAuthorization();

    const set = await managePrimaryEmployment.execute(
      {
        command: "set",
        employmentId: seeded.inScopeEnabledId,
      },
      { authorization },
    );
    expect(set).toEqual({ changed: true, result: null });
    const repeatedSet = await managePrimaryEmployment.execute(
      {
        command: "set",
        employmentId: seeded.inScopeEnabledId,
      },
      { authorization },
    );
    expect(repeatedSet).toEqual({ changed: false, result: null });
    expect(
      await getPg().db.query.employments.findMany({
        columns: { id: true, isPrimary: true },
        where: { userId: seeded.inScopeEnabledUserId },
      }),
    ).toEqual(
      expect.arrayContaining([
        { id: seeded.inScopeEnabledId, isPrimary: true },
        { id: seeded.outOfScopeOldPrimaryId, isPrimary: false },
      ]),
    );

    const oldPrimaryFailure = await captureRejection(
      managePrimaryEmployment.execute(
        {
          command: "set",
          employmentId: seeded.outOfScopeOldPrimaryId,
        },
        { authorization },
      ),
    );
    expect(oldPrimaryFailure).toBeInstanceOf(EmploymentNotFoundError);

    const cleared = await managePrimaryEmployment.execute(
      {
        command: "clear",
        employmentId: seeded.inScopeEnabledId,
      },
      { authorization },
    );
    expect(cleared).toEqual({ changed: true, result: null });
    const repeatedClear = await managePrimaryEmployment.execute(
      {
        command: "clear",
        employmentId: seeded.inScopeEnabledId,
      },
      { authorization },
    );
    expect(repeatedClear).toEqual({ changed: false, result: null });
    expect(
      await getPg().db.query.employments.findMany({
        columns: { id: true, isPrimary: true },
        where: { userId: seeded.inScopeEnabledUserId },
      }),
    ).toEqual(
      expect.arrayContaining([
        { id: seeded.inScopeEnabledId, isPrimary: false },
        { id: seeded.outOfScopeOldPrimaryId, isPrimary: false },
      ]),
    );
  });
});

function createSubject() {
  const repositories = createAdminApiRepositories(getPg().db);
  const clock = { nowDate: () => new Date("2026-08-24T00:00:00Z") };
  const unitOfWork = createDocumentCommandUnitOfWork({
    sourceDb: getPg().db,
    clock,
    enqueueRebuildJobs: async () => ({ enqueued: 0, jobIds: [] }),
  });
  const service = createEmploymentService({
    employmentRepository: repositories.employment,
    roleAssignmentResolver: createRoleAssignmentResolver(getPg().db),
    roleRepository: repositories.role,
  });
  const { employment } = createAdminApiUseCases({
    clock,
    endEmployment: createTestEndEmployment({
      sourceDb: getPg().db,
      clock,
      enqueueRebuildJobs: async () => ({ enqueued: 0, jobIds: [] }),
    }),
    unitOfWork,
    userReader: repositories.user,
    sessionRevocation: {
      prepareUserSessionRevocation: async () => {
        throw new Error("unexpected session revocation");
      },
    },
    subjectAccessLifecycle: {
      run: async () => {
        throw new Error("unexpected Subject Access transition");
      },
    },
  });
  return { ...employment, service };
}

function query(pageNum: number, pageSize: number, statuses?: EmploymentStatus[]) {
  return {
    pageNum,
    pageSize,
    conditions: {
      fuzzyConditions: {},
      exactConditions: statuses === undefined ? {} : { statuses },
    },
  };
}

async function scopedAuthorization(denyMutation?: AdminEmploymentAuthorization["denyMutation"]) {
  const { db } = getPg();
  await grantAdminRoleToEmployment(db, seeded.inScopeEnabledId, "iam:hr-admin");
  const authorization = await createTestAdminPolicy(db).getEmploymentAuthorization({
    userId: seeded.inScopeEnabledUserId,
    username: "enabled",
    roles: ["iam:hr-admin"],
  });
  return denyMutation === undefined ? authorization : { ...authorization, denyMutation };
}

async function seedEmploymentGraph(db: DbClient) {
  const inScopeOrg = await seedOrganization(db, organization("IN", "In Scope"));
  const secondScopeOrg = await seedOrganization(db, organization("IN_TWO", "Second Scope Root"));
  const outOfScopeOrg = await seedOrganization(db, organization("OUT", "Out of Scope"));
  const inScopeChildOrg = await seedOrganization(db, {
    ...organization("IN_CHILD", "In Scope Child"),
    parentId: inScopeOrg.id,
    businessParentId: inScopeOrg.id,
  });
  const globalPosition = await seedPosition(db, {
    posCode: "GLOBAL",
    posName: "Global Position",
    status: PositionStatus.Enable,
  });
  const seededUsers = await Promise.all(
    [
      user("enabled"),
      user("paused"),
      user("ended"),
      user("outside"),
      user("tombstone"),
      user("candidate", UserStatus.Pause),
      user("outside-candidate", UserStatus.Disable),
    ].map((values) => seedUser(db, values)),
  );
  const userId = (username: string) => seededUsers.find((item) => item.username === username)!.id;
  const seededEmployments = await Promise.all(
    [
      employment(userId("enabled"), globalPosition.id, inScopeOrg.id, EmploymentStatus.Enable),
      employment(userId("paused"), globalPosition.id, inScopeOrg.id, EmploymentStatus.Pause),
      employment(userId("ended"), globalPosition.id, inScopeOrg.id, EmploymentStatus.Disable),
      {
        ...employment(userId("outside"), globalPosition.id, outOfScopeOrg.id, EmploymentStatus.Enable),
        description: "outside",
      },
      {
        ...employment(userId("tombstone"), globalPosition.id, inScopeOrg.id, EmploymentStatus.Enable),
        isDelete: true,
      },
      {
        ...employment(userId("enabled"), globalPosition.id, outOfScopeOrg.id, EmploymentStatus.Enable),
        isPrimary: true,
      },
    ].map((values) => seedEmployment(db, values)),
  );
  const employmentId = (username: string) => seededEmployments.find((item) => item.userId === userId(username))!.id;
  return {
    inScopeOrgId: inScopeOrg.id,
    inScopeChildOrgId: inScopeChildOrg.id,
    secondScopeOrgId: secondScopeOrg.id,
    outOfScopeOrgId: outOfScopeOrg.id,
    globalPositionId: globalPosition.id,
    inScopeEnabledUserId: userId("enabled"),
    inScopePausedUserId: userId("paused"),
    outOfScopeUserId: userId("outside"),
    candidateUserId: userId("candidate"),
    outsideCandidateUserId: userId("outside-candidate"),
    inScopeEnabledId: employmentId("enabled"),
    inScopePausedId: employmentId("paused"),
    inScopeEndedId: employmentId("ended"),
    outOfScopeId: employmentId("outside"),
    tombstoneId: employmentId("tombstone"),
    outOfScopeOldPrimaryId: seededEmployments.at(-1)!.id,
  };
}

function organization(orgCode: string, orgName: string) {
  return {
    orgCode,
    orgName,
    parentId: -1,
    businessParentId: -1,
    orgType: OrganizationType.Department,
    status: OrganizationStatus.Enable,
  };
}

function user(username: string, status = UserStatus.Enable) {
  return {
    username,
    name: username,
    userType: UserType.Formal,
    status,
  };
}

function employment(userId: number, posId: number, orgId: number, status: EmploymentStatus) {
  return {
    userId,
    posId,
    orgId,
    status,
    isPrimary: false,
    startTime: "2026-01-01",
    endTime: status === EmploymentStatus.Disable ? "2026-02-01" : null,
  };
}
