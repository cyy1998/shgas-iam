import { describe, expect, mock, test } from "bun:test";
import type { SubjectAccessMutationReceipt, SubjectAccessTransitionTarget } from "@backend/identity/subject-access";
import type { DbClient } from "@backend/platform/db";
import { auditLogs, users } from "@backend/platform/db/schema/public";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedEmployment, seedOrganization, seedPosition, seedUser } from "@backend/platform/db/testing/seed";
import { mapUnitOfWork } from "@backend/platform/unit-of-work";
import { createAdminApiRepositories } from "@backend/surfaces/admin/composition/repositories";
import type { createAdminLifecycleRevocation } from "@backend/surfaces/admin/composition/session/session-lifecycle";
import { createAdminApiUnitOfWork } from "@backend/surfaces/admin/composition/tx";
import type { AdminUserAuthorization } from "@backend/surfaces/admin/services/admin-authorization/admin-user-authorization.type";
import { createUserService } from "@backend/surfaces/admin/services/user/user.service";
import { EmploymentStatus, PositionStatus, UserStatus, UserType } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { asc, eq } from "drizzle-orm";
import { createTestAdminPolicy, hrFixtureUsernamePrefix, seedHrActor } from "../support/admin-harness";

type AdminSessionRevocationPort = ReturnType<typeof createAdminLifecycleRevocation>;

const getHarness = useDrizzlePostgresTestHarness();

describe("User administration PostgreSQL authorization", () => {
  test("commits an HR-managed profile and password before revoking Sessions", async () => {
    const seed = await seedUserAdministrationGraph(getHarness().db);
    const authorization = await scopedAuthorization(seed.inScopeOrganizationId);
    const revocationObservations: Array<{
      password: string | null;
      auditActions: string[];
    }> = [];
    const sessionRevocation = mock(async () => {
      const [persistedUser, persistedAudits] = await Promise.all([
        getHarness().db.select({ password: users.password }).from(users).where(eq(users.username, "managed")),
        getHarness().db.select({ action: auditLogs.action }).from(auditLogs).orderBy(asc(auditLogs.id)),
      ]);
      revocationObservations.push({
        password: persistedUser[0]?.password ?? null,
        auditActions: persistedAudits.map((row) => row.action),
      });
      return revokeSummary();
    });
    const fixture = createService(sessionRevocation);

    const profileUpdated = await fixture.service.updateUser(
      "managed",
      {
        name: "Managed Updated",
        mobile: "13900000000",
        userType: UserType.Informal,
      },
      undefined,
      authorization,
    );
    const newPassword = await fixture.service.resetPasswordByUsername("managed", undefined, authorization);
    const persistedUser = await getHarness().db.query.users.findFirst({
      columns: { name: true, mobile: true, wxId: true, userType: true, password: true },
      where: { username: "managed" },
    });
    const persistedAudits = await getHarness().db.query.auditLogs.findMany({
      columns: { action: true },
      orderBy: { id: "asc" },
    });

    expect(profileUpdated).toEqual({ changed: true, result: null });
    expect(newPassword).toEqual({ changed: true, result: "Rand1234" });
    expect(persistedUser).toEqual({
      name: "Managed Updated",
      mobile: "13900000000",
      wxId: null,
      userType: UserType.Informal,
      password: "hashed:Rand1234",
    });
    expect(persistedAudits.map((row) => row.action)).toEqual(["admin.user.update", "admin.user.reset_password"]);
    expect(revocationObservations).toEqual([
      {
        password: "hashed:Rand1234",
        auditActions: ["admin.user.update", "admin.user.reset_password"],
      },
    ]);
    expect(sessionRevocation).toHaveBeenCalledTimes(1);
  });

  test("commits a self-target HR User status change when every Open Employment is in scope", async () => {
    const seed = await seedUserAdministrationGraph(getHarness().db);
    const authorization = await scopedAuthorization(seed.inScopeOrganizationId);
    const revocationObservations: Array<{
      status: UserStatus | null;
      auditActions: string[];
    }> = [];
    const sessionRevocation = mock(async () => {
      const [persistedUser, persistedAudits] = await Promise.all([
        getHarness().db.select({ status: users.status }).from(users).where(eq(users.username, "status-history")),
        getHarness().db.select({ action: auditLogs.action }).from(auditLogs).orderBy(asc(auditLogs.id)),
      ]);
      revocationObservations.push({
        status: persistedUser[0]?.status ?? null,
        auditActions: persistedAudits.map((row) => row.action),
      });
      return revokeSummary();
    });
    const fixture = createService(sessionRevocation);

    const updated = await fixture.service.updateUserStatus(
      "status-history",
      UserStatus.Disable,
      {
        actorType: "admin",
        actorUserId: seed.statusHistoryUserId,
      },
      authorization,
    );
    const persistedUser = await getHarness().db.query.users.findFirst({
      columns: { status: true },
      where: { username: "status-history" },
    });
    const persistedAudits = await getHarness().db.query.auditLogs.findMany({
      columns: { action: true },
      orderBy: { id: "asc" },
    });

    expect(updated).toEqual({ changed: true, result: null });
    expect(persistedUser).toEqual({ status: UserStatus.Disable });
    expect(persistedAudits.map((row) => row.action)).toEqual(["admin.user.status_update"]);
    expect(revocationObservations).toEqual([
      {
        status: UserStatus.Disable,
        auditActions: ["admin.user.status_update"],
      },
    ]);
  });

  test("restoring Pause does not let HR enable a User with an outside Open Employment", async () => {
    const seed = await seedUserAdministrationGraph(getHarness().db);
    const authorization = await scopedAuthorization(seed.inScopeOrganizationId);
    const fixture = createService(mock(async () => revokeSummary()));
    await fixture.service.updateUserStatus("mixed-paused", UserStatus.Disable);
    await fixture.service.updateUserStatus("mixed-paused", UserStatus.Pause);
    const beforeUsers = await getHarness().db.query.users.findMany();
    const beforeEmployments = await getHarness().db.query.employments.findMany();
    const beforeAudits = await getHarness().db.query.auditLogs.findMany();
    const failure = await captureRejection(
      fixture.service.updateUserStatus("mixed-paused", UserStatus.Enable, undefined, authorization),
    );
    expect(failure).toMatchObject({ httpStatus: 403 });
    const afterUsers = await getHarness().db.query.users.findMany();
    const afterEmployments = await getHarness().db.query.employments.findMany();
    const afterAudits = await getHarness().db.query.auditLogs.findMany();
    expect(afterUsers).toEqual(beforeUsers);
    expect(afterEmployments).toEqual(beforeEmployments);
    expect(afterAudits).toEqual(beforeAudits);
  });

  test("rejects mixed-scope and zero-Open HR User status changes without writes", async () => {
    const seed = await seedUserAdministrationGraph(getHarness().db);
    const authorization = await scopedAuthorization(seed.inScopeOrganizationId);
    const sessionRevocation = mock(async () => revokeSummary());
    const fixture = createService(sessionRevocation);
    const usernames = ["ended", "managed", "mixed-paused"];
    for (const username of usernames) {
      const error = await captureRejection(
        fixture.service.updateUserStatus(username, UserStatus.Disable, undefined, authorization),
      );
      expect(error).toMatchObject({ httpStatus: 403 });
    }
    const persistedUsers = await getHarness().db.query.users.findMany({
      columns: { username: true, status: true },
      where: { username: { in: usernames } },
      orderBy: { username: "asc" },
    });
    const persistedAudits = await getHarness().db.query.auditLogs.findMany();

    expect(persistedUsers).toEqual(usernames.map((username) => ({ username, status: UserStatus.Enable })));
    expect(persistedAudits).toEqual([]);
    expect(fixture.subjectAccessLifecycle.run).not.toHaveBeenCalled();
    expect(sessionRevocation).not.toHaveBeenCalled();
  });

  test("rejects ended-only, outside-only, soft-deleted, and non-enabled targets without writes or Session revocation", async () => {
    const seed = await seedUserAdministrationGraph(getHarness().db);
    const authorization = await scopedAuthorization(seed.inScopeOrganizationId);
    const sessionRevocation = mock(async () => revokeSummary());
    const fixture = createService(sessionRevocation);

    for (const username of ["ended", "outside", "deleted"]) {
      const error = await captureRejection(
        fixture.service.updateUser(username, { name: "Forbidden Update" }, undefined, authorization),
      );
      expect(error).toMatchObject({ httpStatus: 403 });
    }
    const passwordFailure = await captureRejection(
      fixture.service.resetPasswordByUsername("paused-user", undefined, authorization),
    );
    expect(passwordFailure).toMatchObject({ httpStatus: 403 });
    const persistedUsers = await getHarness().db.query.users.findMany({
      columns: { username: true, name: true, password: true },
      where: { username: { notLike: `${hrFixtureUsernamePrefix}%` } },
      orderBy: { username: "asc" },
    });
    const persistedAudits = await getHarness().db.query.auditLogs.findMany();

    const usernames = ["deleted", "ended", "managed", "mixed-paused", "outside", "paused-user", "status-history"];
    expect(persistedUsers).toEqual(
      usernames.map((username) => ({ username, name: username, password: `old:${username}` })),
    );
    expect(persistedAudits).toEqual([]);
    expect(fixture.random.password).not.toHaveBeenCalled();
    expect(sessionRevocation).not.toHaveBeenCalled();
  });

  test("fails a non-enabled guarded password write before success audit, revocation, or plaintext return", async () => {
    await seedUserAdministrationGraph(getHarness().db);
    const sessionRevocation = mock(async () => revokeSummary());
    const fixture = createService(sessionRevocation);

    const failure = await captureRejection(fixture.service.resetPasswordByUsername("paused-user"));
    const persistedUser = await getHarness().db.query.users.findFirst({
      columns: { password: true },
      where: { username: "paused-user" },
    });
    const persistedAudits = await getHarness().db.query.auditLogs.findMany();

    expect(failure).toBeInstanceOf(Error);
    expect(persistedUser).toEqual({ password: "old:paused-user" });
    expect(persistedAudits).toEqual([]);
    expect(sessionRevocation).not.toHaveBeenCalled();
  });
});

function createService(revokeUserSessions: AdminSessionRevocationPort["revokeUserSessions"]) {
  const repositories = createAdminApiRepositories(getHarness().db);
  const unitOfWork = createAdminApiUnitOfWork({
    db: getHarness().db,
    logger: { error: mock(() => undefined), warn: mock(() => undefined) },
    organizationDocumentJobProducer: {
      async enqueueOutboxEntries() {
        return { enqueued: 0 };
      },
    },
    userDocumentJobProducer: {
      enqueueOutboxEntries: mock(async () => ({ enqueued: 0, jobIds: [] })),
    } as never,
    clock: { nowDate: () => new Date("2026-08-24T00:00:00Z") },
  });
  const random = {
    password: mock((_length: number) => "Rand1234"),
    uuid: mock(() => "10000000-0000-4000-8000-000000000001"),
  };
  const subjectAccessLifecycle = {
    run: mock(
      async (input: {
        mutate: (receipt: never) => Promise<unknown>;
        revokeSessions?: (
          result: unknown,
          context: { invalidatedSubjectAccessTransitionId: string },
        ) => Promise<unknown>;
      }) => {
        const result = await input.mutate({} as never);
        await input.revokeSessions?.(result, {
          invalidatedSubjectAccessTransitionId: "20000000-0000-4000-8000-000000000001",
        });
        return result;
      },
    ),
  };
  const service = createUserService({
    userRepository: repositories.user,
    customAttributeDefinitions: repositories.customAttribute,
    employmentRepository: repositories.employment,
    roleAssignmentResolver: {
      resolveEffectiveRoles: mock(async () => new Map()),
    },
    roleRepository: repositories.role,

    passwordHasher: {
      hashPassword: mock(async (password: string) => `hashed:${password}`),
    },
    random,
    sessionRevocation: { revokeUserSessions },
    subjectAccessLifecycle: subjectAccessLifecycle as never,
    uow: mapUnitOfWork(unitOfWork, (tx) => ({
      userRepository: tx.repositories.user,
      customAttributeDefinitions: tx.repositories.customAttribute,
      auditService: tx.auditService,
      subjectAccessMutation: {
        async runMutation<T>(
          _receipt: SubjectAccessMutationReceipt,
          mutation: () => Promise<T>,
          _resolveTarget: (result: T) => SubjectAccessTransitionTarget,
        ) {
          return await mutation();
        },
      },
      userDocumentInvalidation: tx.userDocumentInvalidation,
    })),
  });
  return { random, service, subjectAccessLifecycle };
}

function revokeSummary() {
  return { userSessionsTerminated: 0, clientSessionsTerminated: 0, results: [], unfinished: [] };
}

async function scopedAuthorization(inScopeOrganizationId: number): Promise<AdminUserAuthorization> {
  const db = getHarness().db;
  const policy = createTestAdminPolicy(db);
  return await policy.getUserAuthorization(await seedHrActor(db, [inScopeOrganizationId]));
}

async function seedUserAdministrationGraph(db: DbClient) {
  const inScopeOrganization = await seedOrganization(db, { orgCode: "IN" });
  const outsideOrganization = await seedOrganization(db, { orgCode: "OUT" });
  const position = await seedPosition(db, {
    posCode: "GLOBAL",
    posName: "Global Position",
    status: PositionStatus.Enable,
  });
  const seededUsers = await Promise.all(
    [
      user("managed", UserStatus.Enable),
      user("mixed-paused", UserStatus.Enable),
      user("ended", UserStatus.Enable),
      user("outside", UserStatus.Enable),
      user("paused-user", UserStatus.Pause),
      user("deleted", UserStatus.Enable, true),
      user("status-history", UserStatus.Enable),
    ].map((values) => seedUser(db, values)),
  );
  const userId = (username: string) => seededUsers.find((item) => item.username === username)!.id;
  await Promise.all(
    [
      employment(userId("managed"), position.id, inScopeOrganization.id, EmploymentStatus.Pause),
      employment(userId("managed"), position.id, outsideOrganization.id, EmploymentStatus.Enable),
      employment(userId("mixed-paused"), position.id, inScopeOrganization.id, EmploymentStatus.Enable),
      employment(userId("mixed-paused"), position.id, outsideOrganization.id, EmploymentStatus.Pause),
      employment(userId("ended"), position.id, inScopeOrganization.id, EmploymentStatus.Disable),
      employment(userId("outside"), position.id, outsideOrganization.id, EmploymentStatus.Enable),
      employment(userId("paused-user"), position.id, inScopeOrganization.id, EmploymentStatus.Enable),
      employment(userId("deleted"), position.id, inScopeOrganization.id, EmploymentStatus.Enable),
      employment(userId("status-history"), position.id, inScopeOrganization.id, EmploymentStatus.Enable),
      employment(userId("status-history"), position.id, outsideOrganization.id, EmploymentStatus.Disable),
    ].map((values) => seedEmployment(db, values)),
  );
  return {
    inScopeOrganizationId: inScopeOrganization.id,
    statusHistoryUserId: userId("status-history"),
  };
}

function user(username: string, status: UserStatus, isDelete = false) {
  return {
    username,
    name: username,
    password: `old:${username}`,
    userType: UserType.Formal,
    status,
    isDelete,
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
