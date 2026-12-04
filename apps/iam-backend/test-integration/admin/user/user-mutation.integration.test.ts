import { describe, expect, mock, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { AdminMutationCommittedError } from "@backend/directory/admin/mutation";
import { createDelegationService } from "@backend/directory/delegation";
import {
  UserHasOpenEmploymentError,
  UserNotFoundError,
  UsernameAlreadyExistsError,
} from "@backend/directory/domain/user";
import { createAdminUserQueries } from "@backend/directory/user/admin-queries";
import { createAdminUserCommands } from "@backend/identity/account-lifecycle/admin-commands";
import { createAdminAccountQueries } from "@backend/identity/account-lifecycle/admin-queries";
import {
  type AdminUserParticipants,
  bindAdminUserParticipants,
} from "@backend/identity/account-lifecycle/internal/admin-user-participants";
import { createSubjectAccessBarrier, createSubjectAccessOperations } from "@backend/identity/subject-access";
import { createSubjectAccessLifecycle } from "@backend/identity/subject-access/lifecycle";
import { createInMemorySubjectAccessStore } from "@backend/identity/subject-access/testing";
import { createAuditLogWriter, createAuditRepository } from "@backend/platform/db/audit";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import { clientDelegations, users, userWechatExternalBindings } from "@backend/platform/db/schema/public";
import { createSubjectAccessTransitionRepository } from "@backend/platform/db/subject-access-transition";
import {
  seedClient,
  seedEmployment,
  seedPosition,
  seedUser as seedUserRow,
  useDrizzlePostgresTestHarness,
} from "@backend/platform/db/testing";
import { seedOrganization } from "@backend/platform/db/testing/seed";
import { createErrorHandler } from "@backend/platform/http/middlewares/error-handler";
import { BadRequestError } from "@backend/platform/runtime/errors";
import { mapUnitOfWork } from "@backend/platform/unit-of-work";
import { createAdminApiRepositories } from "@backend/surfaces/admin/composition/repositories";
import { createAdminApiCommands } from "@backend/surfaces/admin/composition/source-commands";
import { createAdminAuthorizationContextHandler } from "@backend/surfaces/admin/middlewares/admin-authorization.context";
import { createCustomAttributeAdapter } from "@backend/surfaces/admin/routes/admin/custom-attribute/custom-attribute.adapter";
import { createUserAdapter } from "@backend/surfaces/admin/routes/admin/user/user.adapter";
import { createCustomAttributeDefinitionService } from "@backend/surfaces/admin/services/custom-attribute/custom-attribute.service";
import { addTestAdminAuthorizationMiddleware } from "@backend/surfaces/admin/testing/admin-authorization";
import {
  mountAdminRpc,
  readAdminError,
  readAdminResult,
  requestAdminMutation,
  requestAdminMutationBody,
  requestAdminQuery,
} from "@backend/surfaces/admin/testing/admin-rpc";
import { ClientDelegationStatus, EmploymentStatus, OrganizationType, UserStatus, UserType } from "@iam/contracts-core";
import type { CustomAttributeDefinition } from "@iam/contracts-core/custom-attributes";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { captureRejection } from "@iam/test-support/assertions";
import { eq } from "drizzle-orm";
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
import { createUserDocumentPublicationFixture } from "../support/user-document-workflow";

const getPg = useDrizzlePostgresTestHarness();

type UserPortOverrides = {
  [K in "userRepository" | "auditService" | "userDocumentInvalidation"]?: Partial<AdminUserParticipants[K]>;
};

function decorateUserPorts(ports: AdminUserParticipants, patch: UserPortOverrides) {
  return {
    ...ports,
    userRepository: { ...ports.userRepository, ...patch.userRepository },
    auditService: { ...ports.auditService, ...patch.auditService },
    userDocumentInvalidation: { ...ports.userDocumentInvalidation, ...patch.userDocumentInvalidation },
  };
}

function pauseAfter<Args extends unknown[], Result>(
  write: (...args: Args) => Promise<Result>,
  reached: PromiseWithResolvers<void>,
  release: Promise<void>,
) {
  return async (...args: Args) => {
    const result = await write(...args);
    reached.resolve();
    await release;
    return result;
  };
}

function createCommand({
  decorate = () => ({}),
  prepareRepairError,
  store = createInMemorySubjectAccessStore(),
}: {
  decorate?: (tx: AdminUserParticipants) => UserPortOverrides;
  prepareRepairError?: Error;
  store?: ReturnType<typeof createInMemorySubjectAccessStore>;
} = {}) {
  const repositories = createAdminApiRepositories(getPg().db);
  const warn = mock(() => undefined);
  const enqueueRebuildJobs = mock(async () => ({ enqueued: 1, jobIds: ["user-job"] }));
  const revokeUserSessions = mock(async () => {
    return { userSessionsTerminated: 0, clientSessionsTerminated: 0, results: [], unfinished: [] };
  });
  const clock = { nowDate: () => new Date("2026-09-07T00:00:00Z") };
  const random = { uuid: randomUUID, password: mock(() => "Random123!") };
  const barrier = createSubjectAccessBarrier({ clock, random, store });
  const uow = createDocumentCommandUnitOfWork({ sourceDb: getPg().db, clock, enqueueRebuildJobs, warn });
  const subjectAccessLifecycle = createSubjectAccessLifecycle({
    barrier: prepareRepairError
      ? {
          ...barrier,
          prepareRepair: async () => {
            throw prepareRepairError;
          },
        }
      : barrier,
    logger: { warn },
    random,
    transitionIntent: createSubjectAccessTransitionRepository(getPg().db),
  });
  const source = createTestSourceCommandDependencies({ sourceDb: getPg().db, clock, enqueueRebuildJobs, warn });
  const { employment } = createAdminApiCommands({
    source,
    userReader: repositories.user,
    sessionRevocation: {
      prepareUserSessionRevocation: async () => {
        throw new Error("Unexpected session revocation");
      },
    },
    subjectAccessLifecycle,
  });
  const queries = createAdminUserQueries({
    userRepository: repositories.user,
    customAttributeDefinitions: repositories.customAttribute,
    employmentRepository: repositories.employment,
    roleAssignmentResolver: { resolveEffectiveRoles: async () => new Map() },
    roleRepository: repositories.role,
  });
  return {
    employment: employment.createEmployment,
    endEmployment: employment.endEmployment,
    barrier,
    store,
    enqueueRebuildJobs,
    revokeUserSessions,
    warn,
    random,
    definitions: createCustomAttributeDefinitionService({
      reader: repositories.customAttribute,
      uow: mapUnitOfWork(uow, (tx) => ({
        definitions: tx.repositories.customAttribute,
        audit: tx.auditService,
        userDocumentInvalidation: tx.userDocumentInvalidation,
        organizationDocumentInvalidation: tx.organizationDocumentInvalidation,
      })),
    }),
    service: {
      ...queries,
      ...createAdminAccountQueries({
        getUserDetailForAdmin: queries.getUserDetailForAdmin,
        getUserBySubjectIdentifierForPermittedAdmin: repositories.user.getUserBySubjectIdentifierForPermittedAdmin,
      }),
      ...createAdminUserCommands(
        {
          ...source,
          userRepository: repositories.user,
          passwordHasher: { hashPassword: async (password) => `hash:${password}` },
          random,
          sessionRevocation: { revokeUserSessions },
          subjectAccessLifecycle,
        },
        (tx, recordUserDocumentChanges) => {
          const participants = bindAdminUserParticipants(tx, recordUserDocumentChanges);
          return decorateUserPorts(participants, decorate(participants));
        },
      ),
    },
  };
}

function createUserWriteApp(command = createCommand(), hrActor?: Awaited<ReturnType<typeof seedHrActor>>) {
  const adapter = createUserAdapter({ userService: command.service, random: command.random });
  const definitions = createCustomAttributeAdapter(command.definitions);
  const app = new Hono();
  app.onError(createErrorHandler({ info() {}, warn() {}, error() {} }));
  addTestAdminAuthorizationMiddleware(app, hrActor?.roles ?? ["iam:admin"], hrActor);
  if (hrActor !== undefined) {
    app.use("*", createAdminAuthorizationContextHandler(createTestAdminPolicy(getPg().db)));
  }
  mountAdminRpc(app, { user: adapter.userAdminRouter, customAttribute: definitions.trpc });
  return { app, command };
}

const userDefinition = (code: string, valueType: CustomAttributeDefinition["valueType"]) => ({
  entityType: "user" as const,
  code,
  valueType,
  displayName: code,
});

async function createDefinition(app: Hono, definition: Record<string, unknown>) {
  expect((await requestDefinition(app, "create", definition)).status).toBe(200);
}

function requestDefinition(app: Hono, action: "create" | "update" | "setEnabled", input: Record<string, unknown>) {
  return requestAdminMutation(app, `admin.customAttribute.${action}`, input);
}

function requestUserUnlinkWecom(app: Hono, username: string) {
  return requestAdminMutation(app, "admin.user.unlinkWecom", { username });
}

function requestUserUnlinkWecomExternalBinding(app: Hono, username: string, bindingId: number) {
  return requestAdminMutation(app, "admin.user.unlinkWecomExternalBinding", {
    username,
    bindingId,
  });
}

async function requestUserCreate(app: Hono, input: Record<string, unknown>) {
  return await requestAdminMutation(app, "admin.user.create", input);
}

function requestUserUpdate(app: Hono, username: string, data: Record<string, unknown>) {
  return requestAdminMutation(app, "admin.user.update", { username, data });
}

async function seedUser(status = UserStatus.Enable, isDelete = false) {
  const user = await seedUserRow(getPg().db, {
    username: "user",
    name: "Original",
    userType: UserType.Formal,
    status,
    isDelete,
    password: "old-hash",
    mobile: "13800000000",
  });
  return user;
}

function delegationPeriod(period: "current" | "future" | "past") {
  const periods = {
    current: ["2000-01-01", "2099-01-01"],
    future: ["2099-01-01", "2100-01-01"],
    past: ["2000-01-01", "2001-01-01"],
  } as const;
  const [start, end] = periods[period];
  return { startTime: new Date(start), endTime: new Date(end) };
}

async function seedDelegation(
  userId: number,
  side: "delegator" | "delegatee",
  status: ClientDelegationStatus,
  period: "current" | "future" | "past",
) {
  const other = await seedUserRow(getPg().db, { username: "other", name: "Other" });
  const organization = await seedOrganization(getPg().db, {
    orgCode: "ORG",
    orgName: "Organization",
    orgType: OrganizationType.Company,
  });
  const client = await seedClient(getPg().db, {
    clientCode: "delegation-test",
    clientName: "Delegation",
    clientSecret: "test",
    extAttributes: {},
  });
  const [delegation] = await getPg()
    .db.insert(clientDelegations)
    .values({
      delegatorUserId: side === "delegator" ? userId : other.id,
      delegateeUserId: side === "delegatee" ? userId : other.id,
      organizationScopeId: organization.id,
      status,
      clientId: client.id,
      ...delegationPeriod(period),
    })
    .returning();
  return delegation!;
}

async function facts() {
  return {
    users: await getPg().db.query.users.findMany({
      where: { username: { notLike: `${hrFixtureUsernamePrefix}%` } },
      orderBy: { id: "asc" },
    }),
    audits: await getPg().db.query.auditLogs.findMany({ orderBy: { id: "asc" } }),
    dirty: await getPg().db.query.userDocumentRebuildStates.findMany({ orderBy: { userId: "asc" } }),
  };
}

async function deletionFacts() {
  return {
    ...(await facts()),
    delegations: await getPg().db.select().from(clientDelegations).orderBy(clientDelegations.id),
  };
}

function stableStore(subjectIdentifier: string, state: "enabled" | "disabled" = "enabled") {
  return createInMemorySubjectAccessStore([
    {
      version: 1,
      subjectIdentifier,
      state,
      transitionId: randomUUID(),
      updatedAt: "2026-09-07T00:00:00Z",
    },
  ]);
}

async function transitions() {
  return await getPg().db.query.subjectAccessTransitions.findMany({ orderBy: { createTime: "asc" } });
}

describe("User lifecycle mutations through production PostgreSQL UnitOfWork", () => {
  test("Full Admin restores Pause before HR rehires and enables an ended-only User", async () => {
    const user = await seedUser();
    const organization = await seedOrganization(getPg().db, { orgCode: "IN", orgType: OrganizationType.Company });
    const position = await seedPosition(getPg().db, { posCode: "POS", posName: "Position" });
    const tenure = await seedEmployment(getPg().db, {
      userId: user.id,
      orgId: organization.id,
      posId: position!.id,
      startTime: "2026-01-01",
    });
    const subject = createCommand({ store: stableStore(user.subjectIdentifier) });
    const policy = createTestAdminPolicy(getPg().db);
    const hrActor = await seedHrActor(getPg().db, [organization.id]);
    const hrUser = await policy.getUserAuthorization(hrActor);
    const hrEmployment = await policy.getEmploymentAuthorization(hrActor);
    const full = await policy.getUserAuthorization({ userId: 100, username: "full", roles: ["iam:admin"] });
    await subject.service.updateUserStatus("user", UserStatus.Disable, undefined, full);
    const afterDisable = await getPg().db.query.employments.findMany({ where: { userId: user.id } });
    expect(afterDisable).toEqual([tenure]);
    await subject.endEmployment.execute({ employmentId: tenure.id });
    const historical = await getPg().db.query.employments.findMany({ where: { userId: user.id } });
    const before = await facts();
    const intentsBefore = await transitions();
    for (const status of [UserStatus.Pause, UserStatus.Enable]) {
      const error = await captureRejection(subject.service.updateUserStatus("user", status, undefined, hrUser));
      expect(error).toMatchObject({ httpStatus: 403 });
    }
    const createInput = { username: "user", orgCode: "IN", posCode: "POS" };
    const deniedCreate = await captureRejection(
      subject.employment.execute(createInput, { authorization: hrEmployment }),
    );
    expect(deniedCreate).toMatchObject({ code: "EMPLOYMENT.USER_DISABLED", httpStatus: 409 });
    const afterDenial = await facts();
    const intentsAfter = await transitions();
    expect(afterDenial).toEqual(before);
    expect(intentsAfter).toEqual(intentsBefore);

    const restored = await subject.service.updateUserStatus("user", UserStatus.Pause, undefined, full);
    expect(restored).toEqual({ changed: true, result: null });
    const afterRestore = await getPg().db.query.employments.findMany({ where: { userId: user.id } });
    expect(afterRestore).toEqual(historical);
    const created = await subject.employment.execute(createInput, { authorization: hrEmployment });
    expect(created.changed).toBe(true);
    expect(created.result.id).not.toBe(tenure.id);
    const pending = await facts();
    expect(pending.users[0]!.status).toBe(UserStatus.Pause);
    const enabled = await subject.service.updateUserStatus("user", UserStatus.Enable, undefined, hrUser);
    expect(enabled).toEqual({ changed: true, result: null });
    const after = await facts();
    expect(after.users[0]!.status).toBe(UserStatus.Enable);
    const currentTenures = await getPg().db.query.employments.findMany({
      where: { userId: user.id },
      orderBy: { id: "asc" },
    });
    expect(currentTenures).toMatchObject([
      historical[0]!,
      { id: created.result.id, status: EmploymentStatus.Enable, endTime: null, orgId: organization.id },
    ]);
    const access = await subject.barrier.read(user.subjectIdentifier);
    expect(access).toMatchObject({ state: "blocking" });
  });

  test("missing status/delete and repeated delete return not found without additional effects", async () => {
    const { service } = createCommand();
    for (const operation of [
      () => service.updateUserStatus("missing", UserStatus.Disable),
      () => service.deleteUser("missing"),
    ]) {
      expect(await captureRejection(operation())).toBeInstanceOf(UserNotFoundError);
    }
    expect(await transitions()).toEqual([]);
    await seedUser();
    const result = await service.deleteUser("user");
    expect(result).toEqual({ changed: true, result: null });
    const before = await facts();
    const intentsBefore = await transitions();
    const error = await captureRejection(service.deleteUser("user"));
    expect(error).toBeInstanceOf(UserNotFoundError);
    const after = await facts();
    const intentsAfter = await transitions();
    expect(after).toEqual(before);
    expect(intentsAfter).toEqual(intentsBefore);
  });

  for (const status of [EmploymentStatus.Enable, EmploymentStatus.Pause, EmploymentStatus.Pending]) {
    test(`Open Employment ${status} blocks deletion and restores the barrier`, async () => {
      const user = await seedUser();
      const organization = await seedOrganization(getPg().db, {
        orgCode: "ORG",
        orgName: "Organization",
        orgType: OrganizationType.Company,
      });
      const position = await seedPosition(getPg().db, { posCode: "POS", posName: "Position" });
      await seedEmployment(getPg().db, {
        userId: user.id,
        orgId: organization.id,
        posId: position.id,
        status,
      });
      const { service, store, revokeUserSessions } = createCommand({ store: stableStore(user.subjectIdentifier) });
      const barrierBefore = await store.read(user.subjectIdentifier);
      const before = await facts();
      expect(await captureRejection(service.deleteUser("user"))).toBeInstanceOf(UserHasOpenEmploymentError);
      const after = await facts();
      const barrierAfter = await store.read(user.subjectIdentifier);
      const intents = await transitions();
      expect(after).toEqual(before);
      expect(barrierAfter).toEqual(barrierBefore);
      expect(intents).toMatchObject([{ status: "rolled_back", targetState: "rollback" }]);
      expect(revokeUserSessions).not.toHaveBeenCalled();
    });
  }

  test("an open delegation between other Users does not block deletion", async () => {
    const user = await seedUser();
    const unrelated = await seedUserRow(getPg().db, { username: "unrelated", name: "Unrelated" });
    await seedDelegation(unrelated.id, "delegator", ClientDelegationStatus.Enable, "current");
    const { service } = createCommand({ store: stableStore(user.subjectIdentifier) });
    const before = await deletionFacts();
    const result = await service.deleteUser("user");
    const after = await deletionFacts();
    expect(result).toEqual({ changed: true, result: null });
    expect(after.delegations).toEqual(before.delegations);
  });

  test("deletion returns the stable delegation conflict without effects", async () => {
    const user = await seedUser();
    await seedDelegation(user.id, "delegatee", ClientDelegationStatus.Enable, "past");
    const command = createCommand({ store: stableStore(user.subjectIdentifier) });
    const { app } = createUserWriteApp(command);
    const before = await deletionFacts();
    const response = await requestAdminMutation(app, "admin.user.delete", { username: "user" });
    const body = await readAdminError(response);
    expect(response.status).toBe(409);
    const message = "该用户存在未结束的委托，无法删除；请先结束相关委托";
    expect(body).toMatchObject({ serviceCode: "USER.HAS_OPEN_CLIENT_DELEGATION", serviceMessage: message });
    expect(await deletionFacts()).toEqual(before);
    expect(command.enqueueRebuildJobs).not.toHaveBeenCalled();
    expect(command.revokeUserSessions).not.toHaveBeenCalled();
  });

  test("open Delegations on either side block deletion throughout their periods and restore access", async () => {
    const { db } = getPg();
    const user = await seedUser();
    const delegation = await seedDelegation(user.id, "delegator", ClientDelegationStatus.Enable, "current");
    const { service, store, enqueueRebuildJobs, revokeUserSessions } = createCommand({
      store: stableStore(user.subjectIdentifier),
    });
    const barrierBefore = await store.read(user.subjectIdentifier);
    let attempts = 0;

    for (const [delegatorUserId, delegateeUserId] of [
      [delegation.delegatorUserId, delegation.delegateeUserId],
      [delegation.delegateeUserId, delegation.delegatorUserId],
    ]) {
      for (const period of ["current", "future", "past"] as const) {
        for (const status of [ClientDelegationStatus.Enable, ClientDelegationStatus.Pause]) {
          await db
            .update(clientDelegations)
            .set({
              delegatorUserId,
              delegateeUserId,
              status,
              ...delegationPeriod(period),
            })
            .where(eq(clientDelegations.id, delegation.id));
          const before = await deletionFacts();
          const failure = await captureRejection(service.deleteUser("user"));
          expect(failure).toMatchObject({ code: "USER.HAS_OPEN_CLIENT_DELEGATION", httpStatus: 409 });
          expect(await deletionFacts()).toEqual(before);
          expect(await store.read(user.subjectIdentifier)).toEqual(barrierBefore);
          const intents = await transitions();
          expect(intents).toHaveLength(++attempts);
          expect(intents.at(-1)).toMatchObject({ status: "rolled_back", targetState: "rollback" });
          expect(enqueueRebuildJobs).not.toHaveBeenCalled();
          expect(revokeUserSessions).not.toHaveBeenCalled();
        }
      }
    }
  });

  describe.each(["delegator", "delegatee"] as const)("Open Delegation deletion gate for %s", (side) => {
    test("an ended delegation permits deletion and preserves history", async () => {
      const user = await seedUser();
      await seedDelegation(user.id, side, ClientDelegationStatus.Disable, "current");
      const { service, barrier, revokeUserSessions } = createCommand({ store: stableStore(user.subjectIdentifier) });
      const before = await deletionFacts();
      const result = await service.deleteUser("user");
      const after = await deletionFacts();
      const access = await barrier.read(user.subjectIdentifier);
      expect(result).toEqual({ changed: true, result: null });
      expect(after.users[0]).toMatchObject({ id: user.id, isDelete: true });
      expect(after.delegations).toEqual(before.delegations);
      expect(after.audits).toMatchObject([{ action: "admin.user.delete", details: { changed: true } }]);
      expect(after.dirty).toMatchObject([{ userId: user.id, version: "1" }]);
      expect(access.state).toBe("disabled");
      expect(revokeUserSessions).toHaveBeenCalledTimes(1);
    });

    test("ending the delegation through the Internal command releases the deletion gate", async () => {
      const user = await seedUser();
      const delegation = await seedDelegation(user.id, side, ClientDelegationStatus.Pause, "future");
      const { service } = createCommand({ store: stableStore(user.subjectIdentifier) });
      const error = await captureRejection(service.deleteUser("user"));
      expect(error).toMatchObject({ code: "USER.HAS_OPEN_CLIENT_DELEGATION" });
      const delegations = createDelegationService({
        db: getPg().db,
        recordAudit: async (tx, event) =>
          createAuditLogWriter({ sourceApp: "iam", auditRepository: createAuditRepository(tx) }).recordAuditLog(event),
      });
      await delegations.update(
        delegation.id,
        { status: ClientDelegationStatus.Disable },
        { kind: "client", clientId: delegation.clientId },
        { actionPrefix: "internal", actor: { actorType: "client", actorClientCode: "delegation-test" } },
      );
      const ended = await deletionFacts();
      expect(ended.delegations).toMatchObject([{ id: delegation.id, status: ClientDelegationStatus.Disable }]);
      const result = await service.deleteUser("user");
      const after = await deletionFacts();
      expect(result).toEqual({ changed: true, result: null });
      expect(after.users[0]).toMatchObject({ id: user.id, isDelete: true });
      expect(after.delegations).toEqual(ended.delegations);
      expect(after.audits.map((audit) => audit.action)).toEqual(["internal.delegation.update", "admin.user.delete"]);
    }, 25_000);
  });

  for (const status of [UserStatus.Enable, UserStatus.Pause, UserStatus.Disable]) {
    test(`same status ${status} records intent audit without dirty or awaiting publication`, async () => {
      const user = await seedUser(status);
      const initialStore = stableStore(user.subjectIdentifier, status === UserStatus.Enable ? "enabled" : "disabled");
      const { service, store, enqueueRebuildJobs, revokeUserSessions } = createCommand({ store: initialStore });
      const barrierBefore = await store.read(user.subjectIdentifier);
      const result = await service.updateUserStatus("user", status);
      const after = await facts();
      const barrierAfter = await store.read(user.subjectIdentifier);
      const backlog = await store.inspectRepairBacklog();
      const intents = await transitions();
      expect(result).toEqual({ changed: false, result: null });
      expect(after.users).toEqual([user]);
      expect(after.audits).toMatchObject([{ action: "admin.user.status_update", details: { changed: false } }]);
      expect(after.dirty).toEqual([]);
      expect(barrierAfter).toEqual(barrierBefore);
      expect(backlog.count).toBe(0);
      expect(intents).toMatchObject([{ status: "committed", targetState: "rollback" }]);
      expect(enqueueRebuildJobs).not.toHaveBeenCalled();
      expect(revokeUserSessions).not.toHaveBeenCalled();
    });
  }

  test("enabling commits facts and leaves access blocking until publication", async () => {
    const user = await seedUser(UserStatus.Disable);
    const { service, store, barrier, revokeUserSessions } = createCommand({
      store: stableStore(user.subjectIdentifier, "disabled"),
    });
    const result = await service.updateUserStatus("user", UserStatus.Enable);
    const after = await facts();
    const record = await barrier.read(user.subjectIdentifier);
    const backlog = await store.inspectRepairBacklog();
    const intents = await transitions();
    expect(result).toEqual({ changed: true, result: null });
    expect(after.users[0]).toMatchObject({ status: UserStatus.Enable });
    expect(after.audits).toMatchObject([{ action: "admin.user.status_update", details: { changed: true } }]);
    expect(after.dirty).toMatchObject([{ version: "1" }]);
    expect(intents).toMatchObject([{ status: "committed", targetState: "enabled" }]);
    expect(record.state).toBe("blocking");
    expect(backlog.count).toBe(1);
    expect(revokeUserSessions).not.toHaveBeenCalled();
  });

  for (const operation of ["status", "delete"] as const) {
    const action = operation === "status" ? "admin.user.status_update" : "admin.user.delete";
    const writeMethod = operation === "status" ? "updateUserByUsername" : "softDeleteUserByUsername";
    const disable = (service: ReturnType<typeof createCommand>["service"]) =>
      service.updateUserStatus("user", UserStatus.Disable);
    const remove = (service: ReturnType<typeof createCommand>["service"]) => service.deleteUser("user");
    const mutate = operation === "status" ? disable : remove;
    test(`${operation} rolls back at each stage of the User lifecycle transaction`, async () => {
      const user = await seedUser();
      for (const stage of ["audit", "dirty", "zero-row"] as const) {
        const sentinel = new Error(`injected ${stage}`);
        const { service, store, enqueueRebuildJobs, revokeUserSessions } = createCommand({
          decorate: (tx) => ({
            ...(stage === "audit"
              ? {
                  auditService: {
                    recordAuditLog: failAfter(tx.auditService.recordAuditLog, sentinel),
                  },
                }
              : stage === "dirty"
                ? {
                    userDocumentInvalidation: {
                      recordChanges: failAfter(tx.userDocumentInvalidation.recordChanges, sentinel),
                    },
                  }
                : {
                    userRepository: {
                      [writeMethod]: async () => null,
                    },
                  }),
          }),
          store: stableStore(user.subjectIdentifier),
        });
        const before = await facts();
        const barrierBefore = await store.read(user.subjectIdentifier);
        const priorIntents = await transitions();
        const error = await captureRejection(mutate(service));
        if (stage === "zero-row") expect(error).toBeInstanceOf(Error);
        else expect(error).toBe(sentinel);
        const after = await facts();
        const barrierAfter = await store.read(user.subjectIdentifier);
        const intents = await transitions();
        expect(after).toEqual(before);
        expect(barrierAfter).toEqual(barrierBefore);
        expect(intents).toHaveLength(priorIntents.length + 1);
        expect(intents.at(-1)).toMatchObject({ status: "rolled_back", targetState: "rollback" });
        expect(enqueueRebuildJobs).not.toHaveBeenCalled();
        expect(revokeUserSessions).not.toHaveBeenCalled();
      }
    });

    test(`${operation} committed lifecycle failure uses the dedicated error`, async () => {
      const user = await seedUser();
      const { service, barrier } = createCommand({
        prepareRepairError: new Error("repair unavailable"),
        store: stableStore(user.subjectIdentifier),
      });
      const error = await captureRejection(mutate(service));
      expect(error).toBeInstanceOf(AdminMutationCommittedError);
      const after = await facts();
      const intents = await transitions();
      const record = await barrier.read(user.subjectIdentifier);
      expect(after.users[0]).toMatchObject(
        operation === "status" ? { status: UserStatus.Disable } : { isDelete: true },
      );
      expect(after.audits).toMatchObject([{ action, details: { changed: true } }]);
      expect(after.dirty).toMatchObject([{ userId: user.id, version: "1" }]);
      expect(intents).toMatchObject([{ status: "committed", targetState: "disabled" }]);
      expect(record.state).toBe("blocking");
    });

    test(`${operation} bestEffort session failure preserves committed success`, async () => {
      const user = await seedUser();
      const { service, barrier, revokeUserSessions, warn } = createCommand({
        store: stableStore(user.subjectIdentifier),
      });
      revokeUserSessions.mockImplementation(async () => {
        throw new Error("session unavailable");
      });
      const result = await mutate(service);
      const after = await facts();
      const record = await barrier.read(user.subjectIdentifier);
      expect(result).toEqual({ changed: true, result: null });
      expect(after.audits).toMatchObject([{ action, details: { changed: true } }]);
      expect(after.dirty).toMatchObject([{ userId: user.id, version: "1" }]);
      expect(record.state).toBe("disabled");
      expect(revokeUserSessions).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalled();
    });

    test(`${operation} waits for an independent profile transaction and keeps its committed fields`, async () => {
      const user = await seedUser();
      const written = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const first = createCommand({
        decorate: (tx) => ({
          userRepository: {
            updateUserByUsername: pauseAfter(tx.userRepository.updateUserByUsername, written, release.promise),
          },
        }),
      }).service;
      const firstPending = first.updateUser("user", { name: "Concurrent profile" });
      await Promise.race([written.promise, firstPending]);
      const second = createCommand({ store: stableStore(user.subjectIdentifier) }).service;
      const secondPending = mutate(second);
      try {
        await waitForPostgresLock(getPg().sql, '"user"');
      } finally {
        release.resolve();
        await Promise.allSettled([firstPending, secondPending]);
      }
      const firstResult = await firstPending;
      const secondResult = await secondPending;
      const after = await facts();
      expect(firstResult).toEqual({ changed: true, result: null });
      expect(secondResult).toEqual({ changed: true, result: null });
      expect(after.users[0]).toMatchObject({
        name: "Concurrent profile",
        password: "old-hash",
        ...(operation === "status" ? { status: UserStatus.Disable } : { isDelete: true }),
      });
      expect(after.audits.map((audit) => audit.action)).toEqual(["admin.user.update", action]);
      expect(after.dirty).toMatchObject([{ version: "2" }]);
    });

    test(`pending ${operation} lifecycle rejects the competing lifecycle through the durable intent fence`, async () => {
      const user = await seedUser();
      const locked = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const profile = createCommand({
        decorate: (tx) => ({
          userRepository: {
            lockUserByUsername: pauseAfter(tx.userRepository.lockUserByUsername, locked, release.promise),
          },
        }),
      }).service;
      const profilePending = profile.updateUser("user", { name: "Concurrent profile" });
      await Promise.race([locked.promise, profilePending]);
      const store = stableStore(user.subjectIdentifier);
      const first = createCommand({ store }).service;
      const second = createCommand({ store }).service;
      const firstPending = mutate(first);
      try {
        await waitForPostgresLock(getPg().sql, '"user"');
        const error = await captureRejection((operation === "status" ? remove : disable)(second));
        expect(extractPostgresError(error)).toEqual({
          code: "23505",
          constraint: "subject_access_transition_pending_subject_idx",
        });
      } finally {
        release.resolve();
        await Promise.allSettled([profilePending, firstPending]);
      }
      const result = await firstPending;
      const after = await facts();
      const intents = await transitions();
      expect(result).toEqual({ changed: true, result: null });
      expect(after.users[0]).toMatchObject({
        name: "Concurrent profile",
        status: operation === "status" ? UserStatus.Disable : UserStatus.Enable,
        isDelete: operation === "delete",
      });
      expect(after.audits.map((audit) => audit.action)).toEqual(["admin.user.update", action]);
      expect(after.dirty).toMatchObject([{ version: "2" }]);
      expect(intents).toMatchObject([{ status: "committed", targetState: "disabled" }]);
    });
  }
});

describe("User custom attributes through Admin and PostgreSQL", () => {
  test("publishes user attributes and preserves their exact values in Subject Facts", async () => {
    const { app } = createUserWriteApp();
    await createDefinition(app, userDefinition("remote", "boolean"));
    const username = "attribute-target";
    const created = await requestUserCreate(app, { username, name: "Target", userType: UserType.Formal });
    expect(created.status).toBe(200);

    const publication = createUserDocumentPublicationFixture(getPg().db);
    await publication.publishPending();
    const before = await publication.get(username);
    expect(before.customAttributes).toBeUndefined();

    expect((await requestUserUpdate(app, username, { customAttributes: { remote: false } })).status).toBe(200);
    const current = await requestAdminQuery(app, "admin.user.detail", { username });
    expect(await readAdminResult(current)).toMatchObject({ customAttributes: { remote: false } });
    const prior = await publication.get(username);
    expect(prior).toEqual(before);

    await publication.publishPending();
    const published = await publication.get(username);
    expect(published.customAttributes).toEqual({ remote: false });
    expect(publication.facts.get(published.subjectIdentifier ?? "")).toMatchObject({
      facts: { profile: { customAttributes: { remote: false } } },
    });

    for (const enabled of [false, true]) {
      const toggled = await requestDefinition(app, "setEnabled", { entityType: "user", code: "remote", enabled });
      expect(toggled.status).toBe(200);
      const prior = await publication.get(username);
      expect(prior.customAttributes).toEqual(enabled ? undefined : { remote: false });
      await publication.publishPending();
      const next = await publication.get(username);
      expect(next.customAttributes).toEqual(enabled ? { remote: false } : undefined);
    }
    expect((await requestUserUpdate(app, username, { customAttributes: { remote: null } })).status).toBe(200);
    await publication.publishPending();
    const afterClear = await publication.get(username);
    expect(afterClear).toEqual(before);
  });

  test("persists six optional types and redacts value content from audit", async () => {
    const { app } = createUserWriteApp();
    for (const [code, valueType] of [
      ["building", "text"],
      ["desk", "number"],
      ["remote", "boolean"],
      ["start", "date"],
      ["zone", "single_select"],
      ["sites", "text_list"],
    ] as const) {
      await createDefinition(app, {
        ...userDefinition(code, valueType),
        ...(code === "zone" ? { options: [{ code: "north", displayName: "北区", enabled: true }] } : {}),
      });
    }
    const values = {
      building: "private room",
      desk: 0,
      remote: false,
      start: "2024-02-29",
      zone: "north",
      sites: ["Building Z", "Building A", "Building Z"],
    };
    const created = await requestUserCreate(app, {
      username: "attribute-target",
      name: "Target",
      userType: UserType.Formal,
      customAttributes: values,
    });
    expect(created.status).toBe(200);
    const detail = await requestAdminQuery(app, "admin.user.detail", { username: "attribute-target" });
    expect(detail.status).toBe(200);
    expect(await readAdminResult(detail)).toMatchObject({ customAttributes: values });
    const empty = await requestUserUpdate(app, "attribute-target", { customAttributes: {} });
    expect(empty.status).toBe(400);
    expect(await readAdminError(empty)).toMatchObject({ serviceMessage: "至少提交一个用户更新字段" });
    const same = await requestUserUpdate(app, "attribute-target", { customAttributes: values });
    expect(await readAdminResult(same)).toMatchObject({ changed: false });
    const invalid = await requestUserUpdate(app, "attribute-target", {
      name: "must roll back",
      customAttributes: { building: "must roll back too", start: "2026-02-29" },
    });
    expect(invalid.status).toBe(400);
    for (const customAttributes of [
      { building: 1 },
      { desk: "0" },
      { remote: "false" },
      { zone: "not_an_option" },
      { sites: "Building Z" },
    ]) {
      expect((await requestUserUpdate(app, "attribute-target", { customAttributes })).status).toBe(400);
    }
    const nonFinite = await requestAdminMutationBody(
      app,
      "admin.user.update",
      '{"username":"attribute-target","data":{"customAttributes":{"desk":1e999}}}',
    );
    expect(nonFinite.status).toBe(400);
    const unchanged = await requestAdminQuery(app, "admin.user.detail", { username: "attribute-target" });
    expect(await readAdminResult(unchanged)).toMatchObject({ name: "Target", customAttributes: values });
    const cleared = await requestUserUpdate(app, "attribute-target", {
      name: "Updated target",
      customAttributes: { building: "", zone: null, sites: [] },
    });
    expect(cleared.status).toBe(200);
    const current = await requestAdminQuery(app, "admin.user.detail", { username: "attribute-target" });
    expect(await readAdminResult(current)).toMatchObject({
      name: "Updated target",
      customAttributes: { desk: 0, remote: false, start: "2024-02-29" },
    });
    const currentRow = await getPg().db.query.users.findFirst({ where: { username: "attribute-target" } });
    expect(currentRow?.customAttributes).toEqual({ desk: 0, remote: false, start: "2024-02-29" });
    const audit = (await getPg().db.query.auditLogs.findMany({ orderBy: { id: "asc" } })).filter(
      ({ targetType }) => targetType === "user",
    );
    expect(audit.map(({ action }) => action)).toEqual(["admin.user.create", "admin.user.update"]);
    expect(audit[0]).toMatchObject({
      targetCode: "attribute-target",
      details: {
        customAttributeChanges: [
          { attributeCode: "building", action: "set" },
          { attributeCode: "desk", action: "set" },
          { attributeCode: "remote", action: "set" },
          { attributeCode: "start", action: "set" },
          { attributeCode: "zone", action: "set" },
          { attributeCode: "sites", action: "set" },
        ],
      },
    });
    expect(audit[1]).toMatchObject({
      details: {
        customAttributeChanges: [
          { attributeCode: "building", action: "clear" },
          { attributeCode: "zone", action: "clear" },
          { attributeCode: "sites", action: "clear" },
        ],
      },
    });
    expect(JSON.stringify(audit)).not.toMatch(/private room|2024-02-29|Building Z|Building A|must roll back/u);
  });

  test("validates definition identity, option availability and definition reactivation", async () => {
    const { app } = createUserWriteApp();
    await seedUser();
    const key = { entityType: "user", code: "zone" };
    await createDefinition(app, {
      ...userDefinition("zone", "single_select"),
      options: [{ code: "north", displayName: "北区", enabled: true }],
    });
    expect((await requestDefinition(app, "create", userDefinition("zone", "text"))).status).toBe(409);
    await createDefinition(app, { ...userDefinition("zone", "text"), entityType: "position" });
    expect((await requestDefinition(app, "update", { ...key, patch: { valueType: "text" } })).status).toBe(400);
    expect((await requestUserUpdate(app, "user", { customAttributes: { zone: "north" } })).status).toBe(200);
    const edited = await requestDefinition(app, "update", {
      ...key,
      patch: {
        displayName: "办公区域",
        description: "工作地点所在区域",
        orderNum: -3,
        options: [
          { code: "north", displayName: "北区旧址", enabled: false },
          { code: "south", displayName: "南区", enabled: true },
        ],
      },
    });
    expect(edited.status).toBe(200);
    const listed = await requestAdminQuery(app, "admin.customAttribute.list", { entityType: "user" });
    expect(await readAdminResult(listed)).toMatchObject([
      { ...key, valueType: "single_select", displayName: "办公区域" },
    ]);
    const retained = await requestUserUpdate(app, "user", { customAttributes: { zone: "north" } });
    expect(await readAdminResult(retained)).toMatchObject({ changed: false });
    const invalidNew = await requestUserCreate(app, {
      username: "other-user",
      name: "Other",
      userType: UserType.Formal,
      customAttributes: { zone: "north" },
    });
    expect(invalidNew.status).toBe(400);
    const readActive = await requestAdminQuery(app, "admin.user.detail", { username: "user" });
    expect(await readAdminResult(readActive)).toMatchObject({
      customAttributes: { zone: "north" },
      customAttributeDefinitions: [
        {
          displayName: "办公区域",
          description: "工作地点所在区域",
          orderNum: -3,
          options: [
            { code: "north", displayName: "北区旧址", enabled: false },
            { code: "south", enabled: true },
          ],
        },
      ],
    });
    expect((await requestDefinition(app, "setEnabled", { ...key, enabled: false })).status).toBe(200);
    expect((await requestUserUpdate(app, "user", { customAttributes: { zone: "south" } })).status).toBe(400);
    const hidden = await requestAdminQuery(app, "admin.user.detail", { username: "user" });
    expect(await readAdminResult(hidden)).toMatchObject({ customAttributes: {}, customAttributeDefinitions: [] });
    expect((await requestDefinition(app, "setEnabled", { ...key, enabled: true })).status).toBe(200);
    const shown = await requestAdminQuery(app, "admin.user.detail", { username: "user" });
    expect(await readAdminResult(shown)).toMatchObject({ customAttributes: { zone: "north" } });
    expect((await requestUserUpdate(app, "user", { customAttributes: { zone: null } })).status).toBe(200);
    expect((await requestUserUpdate(app, "user", { customAttributes: { zone: "south" } })).status).toBe(200);
    const operations = (await getPg().db.query.auditLogs.findMany({ orderBy: { id: "asc" } })).filter(
      ({ targetType, details }) =>
        targetType === "custom_attribute_definition" &&
        details &&
        typeof details === "object" &&
        "entityType" in details &&
        details.entityType === "user",
    );
    expect(operations.map(({ action, targetCode }) => [action, targetCode])).toEqual([
      ["admin.custom_attribute_definition.create", "zone"],
      ["admin.custom_attribute_definition.update", "zone"],
      ["admin.custom_attribute_definition.disable", "zone"],
      ["admin.custom_attribute_definition.enable", "zone"],
    ]);
  });

  test("denies HR definition access and hides and protects stored user values", async () => {
    const command = createCommand();
    const { app } = createUserWriteApp(command);
    const hr = createUserWriteApp(
      command,
      await seedHrActor(getPg().db, [(await seedOrganization(getPg().db)).id]),
    ).app;
    await seedUser();
    await createDefinition(app, userDefinition("building", "text"));
    const set = await requestUserUpdate(app, "user", { customAttributes: { building: "private room" } });
    expect(set.status).toBe(200);
    const blockedList = await requestAdminQuery(hr, "admin.customAttribute.list", { entityType: "user" });
    const blockedCreate = await requestDefinition(hr, "create", userDefinition("another", "text"));
    const blockedWrite = await requestUserUpdate(hr, "user", { customAttributes: { building: null } });
    expect([blockedList.status, blockedCreate.status, blockedWrite.status]).toEqual([403, 403, 403]);
    const hrDetail = await requestAdminQuery(hr, "admin.user.detail", { username: "user" });
    expect(hrDetail.status).toBe(200);
    const body = await hrDetail.text();
    expect(body).not.toMatch(/customAttributes|customAttributeDefinitions|private room/u);
    const fullDetail = await requestAdminQuery(app, "admin.user.detail", { username: "user" });
    expect(await readAdminResult(fullDetail)).toMatchObject({ customAttributes: { building: "private room" } });
  });

  test("rolls back the user edit and audit together, then allows an explicit retry", async () => {
    const { app } = createUserWriteApp();
    await seedUser();
    await createDefinition(app, userDefinition("building", "text"));
    const failedApp = createUserWriteApp(
      createCommand({
        decorate: (tx) => ({
          auditService: {
            async recordAuditLog(log) {
              await tx.auditService.recordAuditLog(log);
              throw new Error("Injected audit failure after writing to the audit log");
            },
          },
        }),
      }),
    ).app;
    const patch = { name: "Updated", customAttributes: { building: "West" } };
    expect((await requestUserUpdate(failedApp, "user", patch)).status).toBe(500);
    const unchanged = await requestAdminQuery(app, "admin.user.detail", { username: "user" });
    expect(await readAdminResult(unchanged)).toMatchObject({ name: "Original", customAttributes: {} });
    const afterFailure = await facts();
    expect(afterFailure.audits.map(({ action }) => action)).toEqual(["admin.custom_attribute_definition.create"]);
    expect(afterFailure.dirty).toEqual([]);
    expect((await requestUserUpdate(app, "user", patch)).status).toBe(200);
    const updated = await requestAdminQuery(app, "admin.user.detail", { username: "user" });
    expect(await readAdminResult(updated)).toMatchObject({ name: "Updated", customAttributes: { building: "West" } });
  });

  test("keeps independently patched keys when two edits overlap", async () => {
    const command = createCommand();
    const { app } = createUserWriteApp(command);
    await seedUser();
    await createDefinition(app, userDefinition("building", "text"));
    await createDefinition(app, userDefinition("desk", "number"));
    const firstHasLock = Promise.withResolvers<void>();
    const allowFirstSave = Promise.withResolvers<void>();
    const first = createUserWriteApp(
      createCommand({
        decorate: (tx) => ({
          userRepository: {
            async updateUserByUsername(username, data) {
              firstHasLock.resolve();
              await allowFirstSave.promise;
              return await tx.userRepository.updateUserByUsername(username, data);
            },
          },
        }),
      }),
    ).app;
    const firstWrite = requestUserUpdate(first, "user", { customAttributes: { building: "West" } });
    await firstHasLock.promise;
    const secondTakingLock = Promise.withResolvers<void>();
    const second = createUserWriteApp(
      createCommand({
        decorate: (tx) => ({
          userRepository: {
            async lockUserByUsername(username, includeDeleted) {
              secondTakingLock.resolve();
              return await tx.userRepository.lockUserByUsername(username, includeDeleted);
            },
          },
        }),
      }),
    ).app;
    const secondWrite = requestUserUpdate(second, "user", { customAttributes: { desk: 0 } });
    await secondTakingLock.promise;
    allowFirstSave.resolve();
    const writes = await Promise.all([firstWrite, secondWrite]);
    expect(writes.map(({ status }) => status)).toEqual([200, 200]);
    const latest = await requestAdminQuery(app, "admin.user.detail", { username: "user" });
    expect(await readAdminResult(latest)).toMatchObject({ customAttributes: { building: "West", desk: 0 } });
  });
});

describe("User mutations through production PostgreSQL UnitOfWork", () => {
  test("rejects unknown custom attributes without creating a user", async () => {
    const { app } = createUserWriteApp();
    const response = await requestUserCreate(app, {
      username: "attribute-target",
      name: "Target",
      userType: UserType.Formal,
      customAttributes: { unknown_code: "private value" },
    });
    expect(response.status).toBe(400);
    const user = await getPg().db.query.users.findFirst({ where: { username: "attribute-target" } });
    expect(user).toBeUndefined();
  });

  test("unlinks WeCom from a disabled user and audits both results", async () => {
    const { app, command } = createUserWriteApp();
    const target = await seedUserRow(getPg().db, {
      username: "wecom-user",
      name: "User",
      wxId: "Private-Member",
      status: UserStatus.Disable,
    });

    for (const changed of [true, false]) {
      const response = await requestUserUnlinkWecom(app, target.username);
      expect(response.status).toBe(200);
      const result = { changed, result: null };
      expect(await readAdminResult(response)).toMatchObject(result);
    }

    const after = await facts();
    expect(after.users).toMatchObject([{ id: target.id, wxId: null, status: UserStatus.Disable }]);
    expect(after.audits).toMatchObject(
      [true, false].map((changed) => ({
        action: "admin.user.unlink_wecom",
        outcome: "success",
        actorType: "admin",
        actorUsername: "admin",
        actorUserId: 1,
        targetType: "user",
        targetId: target.id,
        targetCode: "wecom-user",
        details: { changed },
      })),
    );
    expect(JSON.stringify(after.audits)).not.toContain("Private-Member");
    expect(after.dirty).toMatchObject([{ userId: target.id, version: "1" }]);
    expect(command.revokeUserSessions).not.toHaveBeenCalled();

    const newOwner = await requestUserCreate(app, {
      username: "other",
      name: "Other User",
      userType: UserType.Formal,
      wxId: "Private-Member",
    });
    expect(newOwner.status).toBe(200);
  });

  test("revokes only the selected external WeCom binding", async () => {
    const { app, command } = createUserWriteApp();
    const target = await seedUserRow(getPg().db, {
      username: "target",
      name: "User",
      wxId: "Member-User",
      status: UserStatus.Disable,
    });
    const other = await seedUserRow(getPg().db, { username: "other", name: "Other User" });
    const [first, second] = await getPg()
      .db.insert(userWechatExternalBindings)
      .values([
        { userId: target.id, corpId: "test-corp", openId: "Private-OpenId-1234" },
        { userId: target.id, corpId: "test-corp", openId: "abc" },
      ])
      .returning();
    if (!first || !second) throw new Error("WeCom test bindings were not inserted");

    const detailResponse = await requestAdminQuery(app, "admin.user.detail", { username: "target" });
    expect(detailResponse.status).toBe(200);
    const detail = await readAdminResult(detailResponse);
    expect(detail).toMatchObject({
      externalWecomBindings: [
        { id: first.id, maskedOpenId: "••••1234" },
        { id: second.id, maskedOpenId: "••••" },
      ],
    });
    expect(JSON.stringify(detail)).not.toContain(first.openId);

    expect((await requestUserUnlinkWecomExternalBinding(app, other.username, first.id)).status).toBe(404);
    for (const changed of [true, false]) {
      const response = await requestUserUnlinkWecomExternalBinding(app, target.username, first.id);
      expect(response.status).toBe(200);
      const result = { changed, result: null };
      expect(await readAdminResult(response)).toMatchObject(result);
    }

    const after = await facts();
    expect(after.users.find((row) => row.id === target.id)?.wxId).toBe("Member-User");
    expect(after.audits).toMatchObject(
      [true, false].map((changed) => ({
        action: "admin.user.unlink_wecom",
        targetId: target.id,
        details: { changed, bindingId: first.id, identityType: "openid" },
      })),
    );
    expect(JSON.stringify(after.audits)).not.toContain(first.openId);
    expect(after.dirty).toHaveLength(0);
    expect(command.revokeUserSessions).not.toHaveBeenCalled();
    const activeBindings = await command.service.listWecomExternalBindings(target.id);
    expect(activeBindings).toMatchObject([{ id: second.id }]);
    const rows = await getPg().db.query.userWechatExternalBindings.findMany({ orderBy: { id: "asc" } });
    expect(rows).toMatchObject([
      { id: first.id, revokedAt: expect.any(Date) },
      { id: second.id, revokedAt: null },
    ]);
  });

  test("soft deletion releases external WeCom identities and preserves their binding history", async () => {
    const { service } = createCommand();
    const target = await seedUser();
    const other = await seedUserRow(getPg().db, { username: "other", name: "Other User" });
    const [binding] = await getPg()
      .db.insert(userWechatExternalBindings)
      .values({ userId: target.id, corpId: "test-corp", openId: "Private-OpenId" })
      .returning();
    if (!other || !binding) throw new Error("WeCom test records were not inserted");

    const result = await service.deleteUser(target.username);
    expect(result).toEqual({ changed: true, result: null });
    await getPg().db.insert(userWechatExternalBindings).values({
      userId: other.id,
      corpId: binding.corpId,
      openId: binding.openId,
    });
    const rows = await getPg().db.query.userWechatExternalBindings.findMany({ orderBy: { id: "asc" } });
    expect(rows).toMatchObject([
      { id: binding.id, userId: target.id, revokedAt: expect.any(Date) },
      { userId: other.id, revokedAt: null },
    ]);
  });

  test("aborts WeCom unlink when document invalidation fails", async () => {
    const target = await seedUserRow(getPg().db, { username: "linked", name: "Linked User", wxId: "Private-Member" });
    const command = createCommand({
      decorate: (tx) => ({
        userDocumentInvalidation: {
          recordChanges: failAfter(
            tx.userDocumentInvalidation.recordChanges,
            new Error("injected document invalidation failure"),
          ),
        },
      }),
    });
    const { app } = createUserWriteApp(command);
    const before = await facts();

    expect((await requestUserUnlinkWecom(app, target.username)).status).toBe(500);
    expect(await facts()).toEqual(before);
    expect(command.enqueueRebuildJobs).not.toHaveBeenCalled();
  });

  test("ordinary profile edits cannot replace or clear a WeCom binding", async () => {
    const { app } = createUserWriteApp();
    const target = await seedUserRow(getPg().db, { username: "linked", name: "Linked User", wxId: "Private-Member" });
    expect((await requestUserUpdate(app, target.username, { wxId: null })).status).toBe(400);
    const update = await requestUserUpdate(app, target.username, { name: "Renamed User", wxId: "Other" });
    expect(update.status).toBe(200);

    const after = await facts();
    expect(after.users).toMatchObject([{ name: "Renamed User", wxId: "Private-Member" }]);
    expect(after.audits).toMatchObject([{ action: "admin.user.update", details: { patch: { name: "Renamed User" } } }]);
    expect(after.audits[0]?.details).not.toHaveProperty("patch.wxId");
  });

  test("denies WeCom unlink to HR who can edit the user's profile", async () => {
    const target = await seedUserRow(getPg().db, { username: "managed", name: "Managed User", wxId: "Private-Member" });
    const organization = await seedOrganization(getPg().db, { orgCode: "IN", orgType: OrganizationType.Company });
    const position = await seedPosition(getPg().db, { posCode: "POS", posName: "Position" });
    await seedEmployment(getPg().db, {
      userId: target.id,
      orgId: organization.id,
      posId: position.id,
      status: EmploymentStatus.Enable,
    });
    const { app } = createUserWriteApp(createCommand(), await seedHrActor(getPg().db, [organization.id]));
    expect((await requestUserUpdate(app, target.username, { name: "HR Edit" })).status).toBe(200);
    const before = await facts();
    expect(before.users).toMatchObject([{ name: "HR Edit", wxId: "Private-Member" }]);

    expect((await requestUserUnlinkWecom(app, target.username)).status).toBe(403);
    expect(await facts()).toEqual(before);
  });

  test.each([
    ["mobile", "12345678", DirectoryErrorCode.MobileAlreadyExists],
    ["wxId", "Member-A", DirectoryErrorCode.WxIdAlreadyExists],
  ] as const)(
    "disabled users retain %s until soft deletion, which preserves the old value",
    async (field, value, code) => {
      const { app } = createUserWriteApp();
      const owner = await requestUserCreate(app, {
        username: "owner",
        name: "Owner",
        userType: UserType.Formal,
        status: UserStatus.Disable,
        [field]: `  ${value}  `,
      });
      expect(owner.status).toBe(200);

      const candidate = { username: "candidate", name: "Candidate", userType: UserType.Formal };
      if (field === "mobile") expect((await requestUserCreate(app, candidate)).status).toBe(200);
      const claim = () =>
        field === "mobile"
          ? requestUserUpdate(app, candidate.username, { mobile: ` ${value}` })
          : requestUserCreate(app, { ...candidate, wxId: ` ${value}` });
      const duplicate = await claim();
      expect(duplicate.status).toBe(409);
      expect(await readAdminError(duplicate)).toMatchObject({ serviceCode: code });
      expect((await facts()).audits).toHaveLength(field === "mobile" ? 2 : 1);

      const removed = await requestAdminMutation(app, "admin.user.delete", { username: "owner" });
      expect(removed.status).toBe(200);
      expect((await claim()).status).toBe(200);
      expect((await facts()).users).toMatchObject([
        { username: "owner", isDelete: true, [field]: value },
        { username: "candidate", isDelete: false, [field]: value },
      ]);
    },
  );

  test.each([
    ["mobile", "17712345678", DirectoryErrorCode.MobileAlreadyExists],
    ["wxId", "Member-A", DirectoryErrorCode.WxIdAlreadyExists],
  ] as const)("concurrent creates cannot claim the same normalized %s", async (field, value, code) => {
    let arrived = 0;
    const gate = Promise.withResolvers<void>();
    const command = createCommand({
      decorate: (tx) => ({
        userRepository: {
          setUserForAdmin: async (input) => {
            if (++arrived === 2) gate.resolve();
            await gate.promise;
            return await tx.userRepository.setUserForAdmin(input);
          },
        },
      }),
    });
    const { app } = createUserWriteApp(command);
    const responses = await Promise.all(
      ["First", "Second"].map((name, index) =>
        requestUserCreate(app, {
          username: name,
          name,
          userType: UserType.Formal,
          [field]: index === 0 ? " " + value : `${value} `,
        }),
      ),
    );
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    const rejected = responses.find((response) => response.status === 409);
    expect(rejected).toBeDefined();
    expect(await readAdminError(rejected!)).toMatchObject({ serviceCode: code });
    const after = await facts();
    expect(after.users).toMatchObject([{ [field]: value }]);
    expect(after.audits).toHaveLength(1);
    expect(after.dirty).toHaveLength(1);
  });

  test("stores blank contacts as null and keeps wxId case significant", async () => {
    const { app } = createUserWriteApp();
    for (const [index, wxId] of [" \t", "", "Member", "member"].entries()) {
      const created = await requestUserCreate(app, {
        username: `user-${index}`,
        name: "User",
        userType: UserType.Formal,
        mobile: " \t",
        wxId,
      });
      expect(created.status).toBe(200);
    }
    expect((await facts()).users.map(({ mobile, wxId }) => ({ mobile, wxId }))).toEqual([
      { mobile: null, wxId: null },
      { mobile: null, wxId: null },
      { mobile: null, wxId: "Member" },
      { mobile: null, wxId: "member" },
    ]);
  });

  test("normalizes User identity writes before PostgreSQL and preserves no-op semantics", async () => {
    const { app } = createUserWriteApp();
    const suffix = "Rest";
    const username = `Mixed-${suffix}`;
    const createInput = {
      username: `  ${username}  `,
      name: `  ${suffix} Name  `,
      mobile: "  12345678 \t",
      wxId: "  Mixed-Wx \t",
      userType: UserType.Formal,
    };
    expect((await requestUserCreate(app, createInput)).status).toBe(200);

    expect((await requestUserUpdate(app, username, { mobile: " 12345678 " })).status).toBe(200);

    const after = await facts();
    expect(after.users).toMatchObject([{ username, name: `${suffix} Name`, mobile: "12345678", wxId: "Mixed-Wx" }]);
    expect(after.audits).toMatchObject([{ action: "admin.user.create" }]);
    expect(after.dirty).toMatchObject([{ version: "1" }]);
  });

  test.each([
    ["active", false],
    ["soft-deleted", true],
  ] as const)("maps a normalized %s username conflict without new facts", async (_, isDelete) => {
    await seedUser(UserStatus.Enable, isDelete);
    const { app, command } = createUserWriteApp();
    const before = await facts();
    const response = await requestUserCreate(app, {
      username: "  user  ",
      name: "Duplicate",
      userType: UserType.Formal,
    });
    const body = await readAdminError(response);
    expect(response.status).toBe(409);
    expect(body).toMatchObject({
      serviceCode: DirectoryErrorCode.UsernameAlreadyExists,
      serviceMessage: "用户名已存在",
    });
    expect(await facts()).toEqual(before);
    expect(command.random.password).not.toHaveBeenCalled();
  });

  test("concurrent username creates reach the real unique constraint and only one commits", async () => {
    let arrived = 0;
    const gate = Promise.withResolvers<void>();
    const { service } = createCommand({
      decorate: (tx) => ({
        userRepository: {
          getAnyUserByUsername: async (username) => {
            const row = await tx.userRepository.getAnyUserByUsername(username);
            if (++arrived === 2) gate.resolve();
            await gate.promise;
            return row;
          },
        },
      }),
    });
    const results = await Promise.allSettled(
      ["First", "Second"].map((name) => service.setUserForAdmin({ username: "user", name, userType: UserType.Formal })),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")?.reason).toBeInstanceOf(UsernameAlreadyExistsError);
    const after = await facts();
    expect(after.users).toHaveLength(1);
    expect(after.audits).toHaveLength(1);
    expect(after.dirty).toMatchObject([{ version: "1" }]);
  });

  test("transaction precheck catches a tombstone appearing after the root precheck", async () => {
    const { service } = createCommand({
      decorate: (tx) => ({
        userRepository: {
          getAnyUserByUsername: async (username) => {
            await seedUser(UserStatus.Enable, true);
            return await tx.userRepository.getAnyUserByUsername(username);
          },
        },
      }),
    });
    const error = await captureRejection(
      service.setUserForAdmin({ username: "user", name: "Duplicate", userType: UserType.Formal }),
    );
    expect(error).toBeInstanceOf(UsernameAlreadyExistsError);
    const after = await facts();
    expect(after.users).toMatchObject([{ isDelete: true, password: "old-hash" }]);
    expect(after.audits).toEqual([]);
    expect(after.dirty).toEqual([]);
  });

  test("create reports committed failure when Subject Access repair preparation fails", async () => {
    const { service } = createCommand({ prepareRepairError: new Error("repair unavailable") });
    const error = await captureRejection(
      service.setUserForAdmin({ username: "user", name: "User", userType: UserType.Formal }),
    );
    expect(error).toBeInstanceOf(AdminMutationCommittedError);
    expect(error).toMatchObject({ code: "ADMIN_MUTATION_COMMITTED", httpStatus: 500 });
    const after = await facts();
    expect(after.users).toHaveLength(1);
    expect(after.audits).toMatchObject([{ action: "admin.user.create", details: { changed: true } }]);
    expect(after.dirty).toMatchObject([{ version: "1" }]);
    expect(JSON.stringify(error)).not.toContain("Random123!");
  });

  test("create failure before commit preserves the original failure and rolls back", async () => {
    const sentinel = new Error("audit unavailable");
    const { service, enqueueRebuildJobs } = createCommand({
      decorate: (tx) => ({
        auditService: {
          recordAuditLog: failAfter(tx.auditService.recordAuditLog, sentinel),
        },
      }),
    });
    const error = await captureRejection(
      service.setUserForAdmin({ username: "user", name: "User", userType: UserType.Formal }),
    );
    expect(error).toBe(sentinel);
    expect(await facts()).toEqual({ users: [], audits: [], dirty: [] });
    expect(enqueueRebuildJobs).not.toHaveBeenCalled();
  });

  test("zero-row create fails closed", async () => {
    const { service } = createCommand({
      decorate: (tx) => ({
        userRepository: { setUserForAdmin: async () => null },
      }),
    });
    const error = await captureRejection(
      service.setUserForAdmin({ username: "user", name: "User", userType: UserType.Formal }),
    );
    expect(error).toBeInstanceOf(Error);
    expect(await facts()).toEqual({ users: [], audits: [], dirty: [] });
  });

  test("create returns a safe resource and one-time password with committed audit and dirty", async () => {
    const { service } = createCommand();
    const result = await service.setUserForAdmin({ username: "user", name: "User", userType: UserType.Formal });
    expect(result).toMatchObject({
      changed: true,
      result: {
        username: "user",
        generatedPassword: "Random123!",
        user: { username: "user", name: "User" },
      },
    });
    expect(result.result.user).not.toHaveProperty("password");
    const after = await facts();
    expect(after.users[0]).toMatchObject({
      status: UserStatus.Enable,
      password: "hash:Random123!",
      subjectIdentifier: expect.any(String),
    });
    expect(after.audits).toMatchObject([
      { action: "admin.user.create", targetCode: "user", details: { changed: true, passwordProvided: false } },
    ]);
    expect(after.dirty).toMatchObject([{ userId: after.users[0]!.id, version: "1" }]);
    expect(JSON.stringify(after.audits)).not.toContain("Random123!");
    expect(JSON.stringify(result)).not.toContain("hash:");
  });

  test("real unique violation retains Drizzle cause and unknown constraints remain internal", async () => {
    await seedUser();
    const raw = await captureRejection(
      getPg().db.insert(users).values({ username: "user", name: "Duplicate", userType: UserType.Formal }),
    );
    expect(raw).toHaveProperty("cause");
    expect(extractPostgresError(raw)?.code).toBe("23505");
    await getPg().sql`create unique index user_test_name_unique on "user"(name)`;
    try {
      const before = await facts();
      const error = await captureRejection(
        createCommand().service.setUserForAdmin({ username: "other", name: "Original", userType: UserType.Formal }),
      );
      expect(error).not.toBeInstanceOf(UsernameAlreadyExistsError);
      expect(extractPostgresError(error)).toEqual({ code: "23505", constraint: "user_test_name_unique" });
      expect(await facts()).toEqual(before);
    } finally {
      await getPg().sql`drop index user_test_name_unique`;
    }
  });

  test("empty/missing updates fail and equal profile values do not write audit or dirty", async () => {
    await seedUser();
    const { service, enqueueRebuildJobs } = createCommand();
    const before = await facts();
    expect(await captureRejection(service.updateUser("missing", {}))).toBeInstanceOf(BadRequestError);
    const missing = await captureRejection(service.updateUser("missing", { name: "Name" }));
    expect(missing).toBeInstanceOf(UserNotFoundError);
    const same = await service.updateUser("user", { name: "Original", mobile: "13800000000" });
    expect(same).toEqual({ changed: false, result: null });
    expect(await facts()).toEqual(before);
    expect(enqueueRebuildJobs).not.toHaveBeenCalled();
  });

  test("User profile edits roll back source, audit and publication at each failure site", async () => {
    await seedUser();
    for (const stage of ["audit", "dirty"] as const) {
      const sentinel = new Error(`injected ${stage}`);
      const { service, enqueueRebuildJobs } = createCommand({
        decorate: (tx) => ({
          ...(stage === "audit"
            ? {
                auditService: {
                  recordAuditLog: failAfter(tx.auditService.recordAuditLog, sentinel),
                },
              }
            : {
                userDocumentInvalidation: {
                  recordChanges: failAfter(tx.userDocumentInvalidation.recordChanges, sentinel),
                },
              }),
        }),
      });
      const before = await facts();
      expect(await captureRejection(service.updateUser("user", { name: "Changed" }))).toBe(sentinel);
      expect(await facts()).toEqual(before);
      expect(enqueueRebuildJobs).not.toHaveBeenCalled();
    }
  });

  test("profile update commits before queue notification and masks contacts in audit", async () => {
    const user = await seedUser();
    const { service, enqueueRebuildJobs } = createCommand();
    let observed: Awaited<ReturnType<typeof facts>> | undefined;
    enqueueRebuildJobs.mockImplementation(async () => {
      observed = await facts();
      return { enqueued: 1, jobIds: ["user-job"] };
    });
    const result = await service.updateUser("user", { mobile: "13912345678" });
    expect(result).toEqual({ changed: true, result: null });
    expect(observed?.users[0]).toMatchObject({ mobile: "13912345678" });
    expect(observed?.audits).toMatchObject([{ action: "admin.user.update", details: { changed: true } }]);
    expect(observed?.dirty).toMatchObject([{ userId: user.id, version: "1" }]);
    expect(JSON.stringify(observed?.audits)).not.toContain("13912345678");
  });

  test("zero-row User updates and password resets leave no audit, publication or session effect", async () => {
    await seedUser();
    for (const method of ["updateUserByUsername", "setPassword"] as const) {
      const { service, revokeUserSessions } = createCommand({
        decorate: () => ({ userRepository: { [method]: async () => null } }),
      });
      const before = await facts();
      const error = await captureRejection(
        method === "setPassword"
          ? service.resetPasswordByUsername("user")
          : service.updateUser("user", { name: "Changed" }),
      );
      expect(error).toBeInstanceOf(Error);
      expect(await facts()).toEqual(before);
      expect(revokeUserSessions).not.toHaveBeenCalled();
    }
  });

  for (const status of [UserStatus.Pause, UserStatus.Disable]) {
    test(`guarded reset rejects status ${status} without audit or sessions`, async () => {
      await seedUser(status);
      const { service, revokeUserSessions } = createCommand();
      const before = await facts();
      expect(await captureRejection(service.resetPasswordByUsername("user"))).toBeInstanceOf(UserNotFoundError);
      expect(await facts()).toEqual(before);
      expect(revokeUserSessions).not.toHaveBeenCalled();
    });
  }

  test("reset is a credential change and bestEffort session failure preserves safe success", async () => {
    await seedUser();
    const { service, revokeUserSessions, warn } = createCommand();
    revokeUserSessions.mockImplementation(async () => {
      throw new Error("session unavailable");
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await service.resetPasswordByUsername("user");
      expect(result).toEqual({ changed: true, result: "Random123!" });
    }
    const after = await facts();
    expect(after.users[0]!.password).toBe("hash:Random123!");
    expect(after.audits).toMatchObject([
      { action: "admin.user.reset_password", details: { changed: true, passwordReset: true } },
      { action: "admin.user.reset_password", details: { changed: true, passwordReset: true } },
    ]);
    expect(after.dirty).toEqual([]);
    expect(JSON.stringify(after.audits)).not.toContain("Random123!");
    expect(revokeUserSessions).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalled();
  });

  for (const secondOperation of ["other-field", "same-value"] as const) {
    test(`a waiting ${secondOperation} profile edit observes committed facts`, async () => {
      await seedUser();
      const written = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const first = createCommand({
        decorate: (tx) => ({
          userRepository: {
            updateUserByUsername: pauseAfter(tx.userRepository.updateUserByUsername, written, release.promise),
          },
        }),
      }).service;
      const firstPending = first.updateUser("user", { mobile: "13912345678" });
      await Promise.race([written.promise, firstPending]);
      const secondPending = createCommand().service.updateUser(
        "user",
        secondOperation === "other-field" ? { name: "Changed" } : { mobile: "13912345678" },
      );
      try {
        await waitForPostgresLock(getPg().sql, '"user"');
      } finally {
        release.resolve();
        await Promise.allSettled([firstPending, secondPending]);
      }
      const firstResult = await firstPending;
      const secondResult = await secondPending;
      expect(firstResult).toEqual({ changed: true, result: null });
      expect(secondResult).toEqual({ changed: secondOperation === "other-field", result: null });
      const after = await facts();
      expect(after.users[0]).toMatchObject({
        name: secondOperation === "other-field" ? "Changed" : "Original",
        mobile: "13912345678",
        password: "old-hash",
        status: UserStatus.Enable,
      });
      expect(after.audits).toHaveLength(secondOperation === "other-field" ? 2 : 1);
      expect(after.dirty).toMatchObject([{ version: secondOperation === "other-field" ? "2" : "1" }]);
    });
  }
});

for (const profileState of [
  { status: UserStatus.Pause, isDelete: false },
  { status: UserStatus.Disable, isDelete: false },
  { status: UserStatus.Disable, isDelete: true },
]) {
  test(`permitted Admin reads retained PostgreSQL profile ${JSON.stringify(profileState)}`, async () => {
    const user = await seedUser(profileState.status, profileState.isDelete);
    const command = createCommand();
    const readBarrier = mock(async () => "20000000-0000-4000-8000-000000000001");
    const operations = createSubjectAccessOperations({
      barrier: { readCommittedTransitionId: readBarrier },
      revocation: {
        revokePrincipalSession: command.revokeUserSessions,
        revokeUserSessions: command.revokeUserSessions,
      },
    });
    const detail = await operations.run(async (operation) => {
      await operation.acquireForAuthentication(user.subjectIdentifier);
      return await command.service.getUserDetailForPermittedAdmin(operation, user.subjectIdentifier);
    });
    expect(detail).toMatchObject({ id: user.id, ...profileState });
    expect(readBarrier).toHaveBeenCalledTimes(1);
    expect(command.revokeUserSessions).toHaveBeenCalledTimes(0);
  });
}
