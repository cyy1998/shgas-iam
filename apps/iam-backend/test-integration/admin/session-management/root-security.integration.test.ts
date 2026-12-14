import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { bindClientAdminTransaction, createClientAdmin, createClientRepository } from "@backend/directory/client/admin";
import {
  type ClientCacheInvalidationRuntime,
  createClientCacheInvalidationRuntime,
  createClientSnapshotRuntime,
} from "@backend/identity/client-snapshot";
import { createLoginRestriction } from "@backend/identity/login-restriction/login-restriction";
import { createPostgresLoginRestrictionStore } from "@backend/identity/login-restriction/postgres-login-restriction-store";
import type { ClientSession, UserSession } from "@backend/identity/session-kernel";
import { createSessionPostgresTestScope } from "@backend/identity/session-kernel/testing";
import { AdminSessionRevokeResultSchema } from "@backend/identity/session-management/admin";
import type { SubjectAccessOperation } from "@backend/identity/subject-access";
import {
  createSubjectAccessOperations,
  createSubjectAccessReader,
  requireSubjectAccessOperation,
  revokeClientSessionsByClientCode,
} from "@backend/identity/subject-access";
import { createSourceUnitOfWork, type Database } from "@backend/platform/db";
import { relations } from "@backend/platform/db/relations";
import { clientDelegations, users } from "@backend/platform/db/schema/public";
import { seedClient, seedEmployment, seedUser, useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedOrganization, seedPosition, seedRole } from "@backend/platform/db/testing/seed";
import createApp from "@backend/platform/http/core/create-app";
import { createRouter } from "@backend/platform/http/core/create-router";
import { createErrorHandler } from "@backend/platform/http/middlewares/error-handler";
import appConfig from "@backend/surfaces/admin/app.config";
import {
  createAdminApiCommands,
  createAdminApiRepositories,
  createAdminSourceCommandDependencies,
  createRootSecurityComposition,
} from "@backend/surfaces/admin/bootstrap";
import { router } from "@backend/surfaces/admin/lib/trpc";
import type { AdminBindings } from "@backend/surfaces/admin/middlewares/admin-bindings";
import { createClientSsoAdapter } from "@backend/surfaces/admin/routes/admin/client-sso/client-sso.adapter";
import { createSessionManagementAdapter } from "@backend/surfaces/admin/routes/admin/session-management/session-management.adapter";
import { SessionManagementSessionListResultVoSchema } from "@backend/surfaces/admin/routes/admin/session-management/session-management.schema";
import { createUserAdapter } from "@backend/surfaces/admin/routes/admin/user/user.adapter";
import { createTrpcRoute } from "@backend/surfaces/admin/routes/trpc/trpc.index";
import {
  addTestAdminAuthorizationMiddleware,
  testAdminAuthorizationPolicy,
} from "@backend/surfaces/admin/testing/admin-authorization";
import {
  mountAdminRpc,
  readAdminError,
  readAdminResult,
  requestAdminMutation,
  requestAdminQuery,
} from "@backend/surfaces/admin/testing/admin-rpc";
import {
  ClientDelegationStatus,
  ClientStatus,
  EmploymentStatus,
  OrganizationType,
  RoleStatus,
  UserStatus,
  UserType,
} from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { captureRejection } from "@iam/test-support/assertions";
import { useExclusiveRedisTestHarness } from "@iam/test-support/bun-redis";
import { runWithOwnedTestResources } from "@iam/test-support/external-test-resources";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Hono, type MiddlewareHandler } from "hono";
import pino from "pino";

const getPg = useDrizzlePostgresTestHarness();
const getRedis = useExclusiveRedisTestHarness();

async function fixture() {
  const { db } = getPg();
  const scope = createSessionPostgresTestScope(db);
  const barrierScope = await getRedis().openScope("admin-api", ["redis", "observer"]);
  const close = barrierScope.close;
  try {
    const kernel = scope.createFactoryForOperations<SubjectAccessOperation>(requireSubjectAccessOperation);
    const account = await seedUser(getPg().db, {
      username: `root-${randomUUID()}`,
      name: "Root Security",
      userType: UserType.Formal,
      status: UserStatus.Enable,
      password: "old-hash",
    });
    const repositories = createAdminApiRepositories(getPg().db);
    const errorLogs: Array<Record<string, unknown>> = [];
    const logger = {
      info() {},
      warn() {},
      error(fields: Record<string, unknown>) {
        errorLogs.push(fields);
      },
      bindings: () => ({ sourceApp: "root-security-test" }),
    };
    const userDocumentJobProducer = { enqueueOutboxEntries: async () => ({ enqueued: 0, jobIds: [] }) };
    const clock = { nowDate: () => new Date() };
    const random = { uuid: randomUUID };
    const store = createSubjectAccessReader(db);
    const loginRestriction = createLoginRestriction({
      clock: { now: Date.now },
      random,
      store: createPostgresLoginRestrictionStore(db),
    });
    const source = createAdminSourceCommandDependencies({
      db: getPg().db,
      clock,
      logger,
      jobProducer: userDocumentJobProducer,
    });
    const candidate = createRootSecurityComposition({
      kernel,
      db,
      operations: createSubjectAccessOperations({ store }),
      config: { allowedClientCodes: ["iam-admin"] },
      user: {
        userRepository: repositories.user,
        customAttributeDefinitions: repositories.customAttribute,
        employmentRepository: repositories.employment,

        roleAssignmentResolver: { resolveEffectiveRoleDetails: async () => new Map() },
        passwordHasher: { hashPassword: async (value) => `hash:${value}` },
        random: { uuid: randomUUID, password: async () => "New-Password-183" },
        ...source,
      },
      sessions: {
        users: repositories.user,
        loginRestrictions: loginRestriction,
      },
    });
    async function create(subjectIdentifier = account.subjectIdentifier, clientId = "client") {
      return await candidate.operations.run(async (operation) => {
        const root = await kernel
          .forOperation(operation)
          .createUserSession({ ...(await operation.acquireForLogin(subjectIdentifier)), amr: ["pwd"] });
        const child = await kernel
          .forOperation(operation)
          .openClientSession(root.observation, { clientId, protocol: "oidc" });
        if (child.status !== "created" && child.status !== "reused") throw new Error("Missing child");
        return { root: root.observation.userSession, child: child.value.clientSession, bearer: root.bearer };
      });
    }
    async function status(token: string) {
      return await candidate.operations.run(
        async (operation) => (await kernel.forOperation(operation).resolveUserSession(token)).status,
      );
    }
    function resolveChild({ clientSessionId, userSessionId, clientId }: ClientSession) {
      return candidate.operations.run((operation) =>
        kernel.forOperation(operation).resolveClientSessionForUse({ userSessionId, clientSessionId, clientId }),
      );
    }
    const useCases = createAdminApiCommands({
      source,
      userReader: repositories.user,
    });
    return {
      ...candidate,
      sessionManagementAdapter: createSessionManagementAdapter({
        sessionManagementService: candidate.sessionManagement,
      }),
      userAdapter: createUserAdapter({
        userService: candidate.user,
        random: { password: async () => "New-Password-183" },
      }),
      useCases,
      store,
      redis: barrierScope.clients.redis,
      redisObserver: barrierScope.clients.observer,
      clientCode: barrierScope.clientCode,
      scope: {
        ...scope,
        close,
      },
      kernel,
      errorLogs,
      loginRestriction,
      account,
      create,
      status,
      resolveChild,
      setUnavailable() {
        scope.setUnavailable(true);
      },
      logger,
    };
  } catch (error) {
    return await runWithOwnedTestResources(async (lifecycle) => {
      lifecycle.registerCleanup(close);
      throw error;
    });
  }
}

async function withFixture(run: (session: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  return await runWithOwnedTestResources(async (lifecycle) => {
    const session = await fixture();
    lifecycle.registerCleanup(session.scope.close);
    await run(session);
  });
}

function createSessionManagementTestApp(f: Awaited<ReturnType<typeof fixture>>, omitPrincipalSession = false) {
  const middlewares: MiddlewareHandler<AdminBindings>[] = [f.authentication.adminAuthenticationHandler];
  if (omitPrincipalSession) {
    middlewares.push(async (c, next) => {
      const actor = c.var.adminActor;
      if (actor) c.set("adminActor", { ...actor, principalSessionId: null });
      await next();
    });
  }

  const authorizedRoutes = createRouter<AdminBindings>();
  addTestAdminAuthorizationMiddleware(authorizedRoutes, { roles: ["iam:admin"] });
  authorizedRoutes.route(
    "/",
    createTrpcRoute(
      router({ admin: router({ sessionManagement: f.sessionManagementAdapter.sessionManagementAdminRouter }) }),
      { authorizationPolicy: testAdminAuthorizationPolicy },
    ),
  );
  return createApp(appConfig, {
    env: { nodeEnv: "production" },
    logger: pino({ enabled: false }),
    routes: { "/routes/trpc/trpc.index.ts": { default: authorizedRoutes } },
    middlewares: { "/routes/trpc/_middleware.ts": { default: middlewares } },
  });
}

const revokeSessions = "admin.sessionManagement.revokeSessions";

type RootSecurityFixture = Awaited<ReturnType<typeof fixture>>;

function clientSsoManagement(
  f: RootSecurityFixture,
  { db = getPg().db, clientCache }: { db?: Database; clientCache?: ClientCacheInvalidationRuntime } = {},
) {
  const { sso: management } = createClientAdmin({
    clientRepository: createClientRepository(db),
    uow: createSourceUnitOfWork(db, f.logger),
    clientCache: clientCache ?? createClientCacheInvalidationRuntime({ redis: f.redis, logger: f.logger }),
    revokeClientSessionsByClientCode,
  });
  return { management, snapshots: createClientSnapshotRuntime({ db, redis: f.redis, logger: f.logger }) };
}

function authenticatedApp(f: RootSecurityFixture, roles = ["iam:admin"]) {
  const app = new Hono<AdminBindings>();
  app.onError(createErrorHandler(f.logger));
  app.use("*", f.authentication.adminAuthenticationHandler);
  addTestAdminAuthorizationMiddleware(app, { roles });
  return app;
}

function adminHeaders(bearer: string) {
  return { Client: "iam-admin", Cookie: `global_session=${bearer}` };
}

function actorFor(f: RootSecurityFixture, current: UserSession) {
  return { actorUserId: f.account.id, principalSessionId: current.userSessionId };
}

test("Admin restriction release audits the effective change and repeated intent while leaving the root active", async () => {
  await withFixture(async (f) => {
    const current = await f.create();
    const userId = f.account.id;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await f.loginRestriction.recordFailure({ triggerMethod: "mobile", userId });
    }
    const query = { pageNum: 1, pageSize: 10, userId };
    const inventory = await f.sessionManagement.listLoginRestrictions(query);
    expect(inventory).toMatchObject({
      total: 1,
      result: [{ user: { id: userId, username: f.account.username }, triggerMethod: "mobile" }],
    });

    const audit = { actorType: "admin" as const, ...actorFor(f, current.root) };
    const released = await f.sessionManagement.releaseLoginRestriction({ userId }, { ...audit, requestId: "release" });
    expect(released).toEqual({ changed: true, result: { failureStateCleared: true } });
    const repeated = await f.sessionManagement.releaseLoginRestriction({ userId }, { ...audit, requestId: "repeat" });
    expect(repeated).toEqual({ changed: false, result: { failureStateCleared: true } });

    const inventoryAfterRelease = await f.sessionManagement.listLoginRestrictions(query);
    expect(inventoryAfterRelease).toMatchObject({ total: 0, result: [] });
    const status = await f.status(current.bearer);
    expect(status).toBe("resolved");
    const audits = await getPg().db.query.auditLogs.findMany({ where: { targetId: userId } });
    const releases = audits.filter((row) => row.action === "admin.login_restriction.release");
    expect(releases).toHaveLength(2);
    expect(releases).toContainEqual(
      expect.objectContaining({
        requestId: "release",
        details: {
          cause: "too_many_login_failures",
          triggerMethod: "mobile",
          changed: true,
          failureStateCleared: true,
        },
      }),
    );
    expect(releases).toContainEqual(
      expect.objectContaining({
        requestId: "repeat",
        details: {
          cause: "too_many_login_failures",
          triggerMethod: "unknown",
          changed: false,
          failureStateCleared: true,
        },
      }),
    );
  });
});

test("formal self revoke and password reset preserve current root, terminate its children and audit actual effects", async () => {
  await withFixture(async (f) => {
    const current = await f.create();
    const other = await f.create();
    const audit = { actorType: "admin" as const, ...actorFor(f, current.root) };
    const result = await f.sessionManagement.revokeSessions(
      { target: { type: "user", userId: f.account.id } },
      actorFor(f, current.root),
      audit,
    );
    expect(result).toMatchObject({
      changed: true,
      result: {
        scope: "user",
        currentPrincipalSessionExcluded: true,
        sessions: {
          userSessionsTerminated: 1,
          clientSessionsTerminated: 2,
          excluded: 1,
        },
      },
    });
    const statuses = [await f.status(current.bearer), await f.status(other.bearer)];
    expect(statuses).toEqual(["resolved", "terminated"]);
    expect((await f.resolveChild(current.child)).status).toBe("missing");
    const later = await f.create();
    const reset = await f.user.resetPasswordByUsername(f.account.username, audit);
    expect(reset).toEqual({ changed: true, result: "New-Password-183" });
    const finalStatuses = [await f.status(current.bearer), await f.status(later.bearer)];
    expect(finalStatuses).toEqual(["resolved", "terminated"]);
    const updated = await getPg().db.query.users.findFirst({ where: { id: f.account.id } });
    expect(updated?.password).toBe("hash:New-Password-183");
    expect(updated?.accessVersion).toBe(f.account.accessVersion);
    const audits = await getPg().db.query.auditLogs.findMany({ where: { targetId: f.account.id } });
    expect(audits.map((row) => row.action)).toContain("admin.user.reset_password");
    expect(audits.filter((row) => row.action === "admin.session.revoke_user")).toHaveLength(1);
  });
});

test.each(["revoke", "password", "release"])(
  "PostgreSQL audit failure rolls back %s together with session or restriction changes",
  async (command) => {
    await withFixture(async (f) => {
      const current = await f.create();
      const other = await f.create();
      const userId = f.account.id;
      const actor = actorFor(f, current.root);
      const audit = { actorType: "admin" as const, ...actor };
      for (let i = 0; i < 5; i++) await f.loginRestriction.recordFailure({ triggerMethod: "password", userId });
      const { sql, db } = getPg();
      await sql.unsafe("ALTER TABLE audit_log ADD CONSTRAINT reject_audit CHECK (false) NOT VALID");
      try {
        const request =
          command === "release"
            ? f.sessionManagement.releaseLoginRestriction({ userId }, audit)
            : command === "password"
              ? f.user.resetPasswordByUsername(f.account.username, audit)
              : f.sessionManagement.revokeSessions({ target: { type: "user", userId } }, actor, audit);
        expect(await captureRejection(request)).toBeInstanceOf(Error);
      } finally {
        await sql.unsafe("ALTER TABLE audit_log DROP CONSTRAINT reject_audit");
      }
      expect((await db.query.users.findFirst({ where: { id: userId } }))?.password).toBe(f.account.password);
      expect(await f.status(other.bearer)).toBe("resolved");
      expect((await f.resolveChild(current.child)).status).toBe("resolved");
      expect(await f.loginRestriction.getRestriction(userId)).not.toBeNull();
      expect(await db.query.auditLogs.findMany()).toEqual([]);
    });
  },
);
test("resetting another account advances its version and audits the reset without touching the actor", async () => {
  await withFixture(async (f) => {
    const current = await f.create();
    const target = await seedUser(getPg().db, { password: "old" });
    const session = await f.create(target.subjectIdentifier);
    const audit = { actorType: "admin" as const, ...actorFor(f, current.root) };
    const result = await f.user.resetPasswordByUsername(target.username, audit);
    expect(result).toEqual({ changed: true, result: "New-Password-183" });
    expect(await f.status(session.bearer)).toBe("version_stale");
    expect(await f.status(current.bearer)).toBe("resolved");
    expect(await getPg().db.query.users.findFirst({ where: { id: target.id } })).toMatchObject({
      accessVersion: 2,
      password: "hash:New-Password-183",
    });
    expect(await getPg().db.query.auditLogs.findMany({ where: { targetId: target.id } })).toMatchObject([
      { action: "admin.user.reset_password" },
    ]);
  });
});
test("formal Admin authentication accepts candidate roots and preserves Cookie on unknown permission", async () => {
  await withFixture(async (f) => {
    const root = await f.create();
    const app = new Hono<AdminBindings>();
    app.onError(createErrorHandler(f.logger));
    app.use("/protected", f.authentication.adminAuthenticationHandler);
    app.get("/protected", (c) => c.json({ allowed: true }));
    const headers = adminHeaders(root.bearer);
    const ok = await app.request("/protected", { headers });
    expect(ok.status).toBe(200);
    f.setUnavailable();
    const unknown = await app.request("/protected", { headers });
    expect(unknown.status).toBe(503);
    expect(unknown.headers.get("set-cookie")).toBeNull();
  });
});

test("formal Admin authentication does not clear global_session when only Authorization was sent", async () => {
  await withFixture(async (f) => {
    const rootWithoutProfile = { bearer: randomUUID() };
    const app = createSessionManagementTestApp(f);

    const response = await app.request(`/rpc/${revokeSessions}`, {
      method: "POST",
      headers: { Client: "iam-admin", Authorization: rootWithoutProfile.bearer },
    });

    expect(response.status).toBe(401);
    expect(response.headers.getSetCookie()).toEqual([]);
  });
});

test("Admin tRPC serializes only session counts after real root authentication and password commit", async () => {
  await withFixture(async (f) => {
    const root = await f.create();
    await f.create();
    const app = authenticatedApp(f);
    mountAdminRpc(app, {
      sessionManagement: f.sessionManagementAdapter.sessionManagementAdminRouter,
      user: f.userAdapter.userAdminRouter,
    });
    const headers = adminHeaders(root.bearer);
    const revoke = await requestAdminMutation(
      app,
      revokeSessions,
      { target: { type: "user", userId: f.account.id } },
      headers,
    );
    expect(revoke.status).toBe(200);
    const body = AdminSessionRevokeResultSchema.parse(await readAdminResult(revoke));
    expect(body.result).toMatchObject({
      scope: "user",
      currentPrincipalSessionExcluded: true,
      sessions: {
        userSessionsTerminated: 1,
        clientSessionsTerminated: 2,
        excluded: 1,
      },
    });
    const reset = await requestAdminMutation(
      app,
      "admin.user.resetPassword",
      { username: f.account.username },
      headers,
    );
    expect(reset.status).toBe(200);
    expect(await readAdminResult(reset)).toEqual({
      changed: true,
      result: "New-Password-183",
    });
  });
});

test("self password reset without the current root rejects before changing PostgreSQL", async () => {
  await withFixture(async (f) => {
    const failure = await captureRejection(
      f.user.resetPasswordByUsername(f.account.username, {
        actorType: "admin",
        actorUserId: f.account.id,
      }),
    );
    expect(failure).toBeInstanceOf(Error);
    const account = await getPg().db.query.users.findFirst({ where: { id: f.account.id } });
    expect(account?.password).toBe("old-hash");
    const audits = await getPg().db.query.auditLogs.findMany({ where: { targetId: f.account.id } });
    expect(audits).toEqual([]);
  });
});

test("lists both session kinds and revokes only the specified client session", async () => {
  await withFixture(async (f) => {
    const current = await f.create();
    const targetUser = await seedUser(getPg().db, {
      username: `target-${randomUUID()}`,
      name: "Disabled target",
      userType: UserType.Formal,
      status: UserStatus.Enable,
    });
    const original = await f.create(targetUser.subjectIdentifier);
    const app = authenticatedApp(f);
    mountAdminRpc(app, { sessionManagement: f.sessionManagementAdapter.sessionManagementAdminRouter });
    const headers = adminHeaders(current.bearer);
    async function list(kind: "userSession" | "clientSession") {
      const input = { conditions: { userId: targetUser.id, kind }, pageNum: 1, pageSize: 1 };
      const response = await requestAdminQuery(app, "admin.sessionManagement.listSessions", input, headers);
      expect(response.status).toBe(200);
      return SessionManagementSessionListResultVoSchema.parse(await readAdminResult(response));
    }
    const roots = await list("userSession");
    const children = await list("clientSession");
    expect(roots).toMatchObject({
      total: 1,
      allowedActions: { revoke: true },
      result: [{ record: { kind: "userSession" } }],
    });
    expect(children).toMatchObject({
      total: 1,
      result: [{ record: { kind: "clientSession", clientId: "client", protocol: "oidc" } }],
    });
    expect(JSON.stringify(children)).not.toContain("subjectContext");
    expect(await f.status(original.bearer)).toBe("resolved");
    async function revoke(target: unknown) {
      const response = await requestAdminMutation(app, revokeSessions, { target }, headers);
      expect(response.status).toBe(200);
      return AdminSessionRevokeResultSchema.parse(await readAdminResult(response));
    }
    const record = children.result[0]?.record;
    if (record?.kind !== "clientSession") throw new Error("Expected a client session");
    const target = { type: "clientSession", clientSessionId: record.clientSessionId };
    expect(target.clientSessionId).toBe(original.child.clientSessionId);
    expect(await revoke(target)).toEqual({
      changed: true,
      result: {
        scope: "session",
        currentPrincipalSessionExcluded: false,
        sessions: { userSessionsTerminated: 0, clientSessionsTerminated: 1, excluded: 0 },
      },
    });
    expect(await f.status(original.bearer)).toBe("resolved");
    expect((await f.resolveChild(original.child)).status).not.toBe("resolved");
    const audit = await getPg().db.query.auditLogs.findFirst({ where: { action: "admin.session.revoke" } });
    expect(audit).toMatchObject({ targetType: "client_session", targetCode: record.clientSessionId });
    const later = await f.create(targetUser.subjectIdentifier);
    expect(await revoke(target)).toMatchObject({ changed: false });
    expect((await f.resolveChild(later.child)).status).toBe("resolved");
    await getPg().db.update(users).set({ accessVersion: 2 }).where(eq(users.id, targetUser.id));
    expect((await list("userSession")).total).toBe(0);
    expect((await list("clientSession")).total).toBe(0);
  });
});
test("delegation-blocked User deletion preserves real access and preserves both session kinds", async () => {
  await withFixture(async (f) => {
    const original = await f.create();
    const other = await seedUser(getPg().db, { username: `delegator-${randomUUID()}`, name: "Delegator" });
    const client = await seedClient(getPg().db, {
      clientCode: f.clientCode("delegation-blocker"),
      clientName: "Delegation blocker",
      clientSecret: "test",
    });
    const organization = await seedOrganization(getPg().db, {
      orgCode: `delegation-${randomUUID()}`,
      orgName: "Delegation scope",
      orgType: OrganizationType.Company,
    });
    const [delegation] = await getPg()
      .db.insert(clientDelegations)
      .values({
        delegatorUserId: other.id,
        delegateeUserId: f.account.id,
        organizationScopeId: organization!.id,
        clientId: client.id,
        status: ClientDelegationStatus.Pause,
        startTime: new Date("2099-01-01"),
        endTime: new Date("2100-01-01"),
      })
      .returning();
    const barrierBefore = await f.store.read(f.account.subjectIdentifier);
    const failure = await captureRejection(f.user.deleteUser(f.account.username));
    expect(failure).toMatchObject({ code: "USER.HAS_OPEN_CLIENT_DELEGATION", httpStatus: 409 });
    const barrierAfter = await f.store.read(f.account.subjectIdentifier);
    const accountAfter = await getPg().db.query.users.findMany({ where: { id: f.account.id } });
    const delegationAfter = await getPg()
      .db.select()
      .from(clientDelegations)
      .where(eq(clientDelegations.id, delegation!.id));
    const audits = await getPg().db.query.auditLogs.findMany({ where: { targetId: f.account.id } });
    const dirty = await getPg().db.query.userDocumentRebuildStates.findMany({ where: { userId: f.account.id } });
    expect(barrierAfter).toEqual(barrierBefore);
    expect(accountAfter).toEqual([f.account]);
    expect(delegationAfter).toEqual([delegation!]);
    expect(audits).toEqual([]);
    expect(dirty).toEqual([]);
    const rootStatus = await f.status(original.bearer);
    const child = await f.operations.run(async (operation) => {
      return await f.kernel.forOperation(operation).resolveClientSessionForUse({
        userSessionId: original.root.userSessionId,
        clientSessionId: original.child.clientSessionId,
        clientId: "client",
      });
    });
    expect(rootStatus).toBe("resolved");
    expect(child.status).toBe("resolved");
  });
});

test.each(["disable", "delete", "resign"])(
  "real account %s commits PostgreSQL and bumps the access version and terminates its sessions",
  async (command) => {
    await withFixture(async (f) => {
      const original = await f.create();
      const audit = { actorType: "admin" as const, actorUserId: f.account.id };
      if (command === "disable") {
        await f.user.updateUserStatus(f.account.username, UserStatus.Disable, audit);
      } else if (command === "delete") {
        await f.user.deleteUser(f.account.username, audit);
      } else {
        await f.useCases.employment.resignUser.execute({ username: f.account.username }, { auditContext: audit });
      }
      const committed = await getPg().db.query.users.findFirst({ where: { id: f.account.id } });
      expect(command === "delete" ? committed?.isDelete : committed?.status === UserStatus.Disable).toBe(true);
      expect(committed?.accessVersion).toBe(f.account.accessVersion + 1);
      expect(await f.status(original.bearer)).toBe("user_disabled");
      const auditRows = await getPg().db.query.auditLogs.findMany({ where: { targetId: f.account.id } });
      expect(auditRows.length).toBeGreaterThan(0);
      // Test-owned source restoration creates a fresh access generation; it is not a production restore workflow.
      await getPg()
        .db.update(users)
        .set({ status: UserStatus.Enable, isDelete: false })
        .where(eq(users.id, f.account.id));
      expect(await f.status(original.bearer)).toBe("version_stale");
      const newer = await f.create();
      expect(await f.status(newer.bearer)).toBe("resolved");
    });
  },
);

test("Role-blocked Client deletion preserves real sessions and cached Snapshot observations", async () => {
  await withFixture(async (f) => {
    const code = f.clientCode("role-blocked");
    const client = await seedClient(getPg().db, {
      clientCode: code,
      clientName: "Role blocked",
      clientSecret: "test-internal",
    });
    await seedRole(getPg().db, {
      clientId: client.id,
      roleCode: code,
      roleName: "Paused reader",
      status: RoleStatus.Pause,
    });
    const original = await f.create(f.account.subjectIdentifier, code);
    const { management, snapshots } = clientSsoManagement(f);
    const warm = await snapshots.client.acquire(code);
    const credential = await snapshots.credential.acquire(code);
    const queries: string[] = [];
    const db = drizzle({
      client: getPg().sql,
      relations,
      logger: { logQuery: (query) => queries.push(query) },
    });
    const probe = createClientSnapshotRuntime({ db, redis: f.redis });
    const failure = await captureRejection(management.deleteClient(code));
    expect(failure).toMatchObject({ code: DirectoryErrorCode.ClientHasRole, httpStatus: 409 });
    const after = await getPg().db.query.clients.findMany({ where: { clientCode: code } });
    const audits = await getPg().db.query.auditLogs.findMany({ where: { targetCode: code } });
    expect(after).toEqual([client]);
    expect(audits).toEqual([]);
    const observed = await probe.client.acquire(code);
    const observedCredential = await probe.credential.acquire(code);
    expect(observed).toEqual(warm);
    expect(observedCredential).toEqual(credential);
    expect(queries).toHaveLength(0);
    expect((await f.resolveChild(original.child)).status).toBe("resolved");
  });
});

test.each(["disable", "delete"] as const)(
  "a committed Client %s invalidates both generic Redis keys",
  async (operation) => {
    await withFixture(async (f) => {
      const code = f.clientCode(operation);
      const secret = `internal-${code}`;
      await seedClient(getPg().db, { clientCode: code, clientName: code, clientSecret: secret, extAttributes: {} });
      const keys = [`client-cache:v1:code:${code}`, `client-cache:v1:secret:${secret}`] as const;
      await f.redis.mset(keys[0], "old-code", keys[1], "old-secret");
      const { management } = clientSsoManagement(f);

      const result = await (operation === "disable"
        ? management.save(code, { status: ClientStatus.Disable })
        : management.deleteClient(code));
      const values = await f.redisObserver.mget(...keys);
      const current = await getPg().db.query.clients.findFirst({ where: { clientCode: code } });

      expect(result.changed).toBe(true);
      expect(values).toEqual([null, null]);
      expect(current).toMatchObject(operation === "disable" ? { status: ClientStatus.Disable } : { isDelete: true });
    });
  },
);

test.each(["pause", "resume", "end", "setPrimary", "clearPrimary", "transfer"] as const)(
  "Employment %s preserves existing UserSession and ClientSession instances and deadlines",
  async (command) => {
    await withFixture(async (f) => {
      const organization = await seedOrganization(getPg().db, {
        orgCode: f.clientCode("employment-org"),
        orgName: "Employment organization",
        orgType: OrganizationType.Department,
      });
      const position = await seedPosition(getPg().db, {
        posCode: f.clientCode("employment-pos"),
        posName: "Original position",
      });
      const destination = await seedPosition(getPg().db, {
        posCode: f.clientCode("employment-dest"),
        posName: "Destination position",
      });
      const employment = await seedEmployment(getPg().db, {
        userId: f.account.id,
        orgId: organization.id,
        posId: position.id,
        startTime: null,
        status: command === "resume" ? EmploymentStatus.Pause : EmploymentStatus.Enable,
        isPrimary: command === "clearPrimary",
      });
      const original = await f.create();
      async function observeSessions() {
        return await f.operations.run(async (operation) => {
          const kernel = f.kernel.forOperation(operation);
          return {
            root: await kernel.resolveUserSession(original.bearer),
            child: await kernel.resolveClientSessionForUse({
              userSessionId: original.root.userSessionId,
              clientSessionId: original.child.clientSessionId,
              clientId: original.child.clientId,
            }),
          };
        });
      }
      const before = await observeSessions();
      expect(before).toMatchObject({
        root: { status: "resolved", value: { userSession: original.root } },
        child: { status: "resolved", value: { clientSession: original.child } },
      });

      const useCases = f.useCases.employment;
      const result =
        command === "pause" || command === "resume"
          ? await useCases.changeEmploymentAvailability.execute({
              employmentId: employment.id,
              command,
              expectedAncestorOrgCode: organization.orgCode,
            })
          : command === "end"
            ? await useCases.endEmployment.execute({ employmentId: employment.id })
            : command === "transfer"
              ? await useCases.transferEmployment.execute({
                  employmentId: employment.id,
                  newOrgCode: organization.orgCode,
                  newPosCode: destination.posCode,
                  isPrimary: false,
                })
              : await useCases.managePrimaryEmployment.execute({
                  employmentId: employment.id,
                  command: command === "setPrimary" ? "set" : "clear",
                });

      expect(result.changed).toBe(true);
      const persisted = await getPg().db.query.employments.findMany({ where: { userId: f.account.id } });
      if (command === "transfer") {
        expect(result.result).toEqual({ id: expect.any(Number) });
        expect(persisted).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: employment.id,
              status: EmploymentStatus.Disable,
              endTime: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/u),
            }),
            expect.objectContaining({
              ...result.result,
              posId: destination.id,
              status: EmploymentStatus.Enable,
              endTime: null,
            }),
          ]),
        );
      } else {
        expect(persisted).toMatchObject([
          {
            id: employment.id,
            status:
              command === "pause"
                ? EmploymentStatus.Pause
                : command === "end"
                  ? EmploymentStatus.Disable
                  : EmploymentStatus.Enable,
            isPrimary: command === "setPrimary",
            endTime: command === "end" ? expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/u) : null,
          },
        ]);
      }
      const after = await observeSessions();
      expect(after).toMatchObject({
        root: { status: "resolved", value: { userSession: original.root } },
        child: { status: "resolved", value: { clientSession: original.child } },
      });
    });
  },
);

test("Client ordinary edits preserve real sessions; formal deletion and explicit retry terminate only that Client", async () => {
  await withFixture(async (f) => {
    const code = f.clientCode("lifecycle");
    await seedClient(getPg().db, {
      clientCode: code,
      clientName: "Lifecycle",
      clientSecret: "test-internal",
      status: ClientStatus.Enable,
    });
    const original = await f.create(f.account.subjectIdentifier, code);
    const other = await f.create();
    const { management } = clientSsoManagement(f);
    for (const patch of [
      { clientName: "Edited" },
      { status: ClientStatus.Maintenance },
      { status: ClientStatus.Disable },
      { status: ClientStatus.Enable },
    ]) {
      await management.save(code, patch);
      expect((await f.resolveChild(original.child)).status).toBe("resolved");
    }
    const app = authenticatedApp(f);
    mountAdminRpc(app, { clientSso: createClientSsoAdapter(management).trpc });
    const headers = adminHeaders(other.bearer);
    const response = await requestAdminMutation(app, "admin.clientSso.delete", { clientCode: code }, headers);
    expect(response.status).toBe(200);
    expect(await readAdminResult(response)).toMatchObject({ changed: true, result: null });
    expect((await f.resolveChild(original.child)).status).toBe("missing");
    const deleted = await getPg().db.query.clients.findFirst({ where: { clientCode: code } });
    expect(deleted?.isDelete).toBe(true);
    const retry = await requestAdminMutation(app, "admin.clientSso.delete", { clientCode: code }, headers);
    expect(retry.status).toBe(200);
    expect(await readAdminResult(retry)).toMatchObject({ changed: false, result: null });
    const after = await f.resolveChild(original.child);
    const otherAfter = await f.resolveChild(other.child);
    expect(after.status).toBe("missing");
    expect(otherAfter.status).toBe("resolved");
    expect(await f.status(original.bearer)).toBe("resolved");
  });
});

test("Admin tRPC keep HR outside session management without changing real records", async () => {
  await withFixture(async (f) => {
    const root = await f.create();
    const app = authenticatedApp(f, ["iam:hr-admin"]);
    mountAdminRpc(app, { sessionManagement: f.sessionManagementAdapter.sessionManagementAdminRouter });
    const headers = adminHeaders(root.bearer);
    const denied = await requestAdminMutation(
      app,
      revokeSessions,
      { target: { type: "user", userId: f.account.id } },
      headers,
    );
    expect(denied.status).toBe(403);
    const status = await f.resolveChild(root.child);
    expect(status.status).toBe("resolved");
    const rows = await getPg().db.query.auditLogs.findMany({ where: { targetId: f.account.id } });
    expect(rows).toEqual([]);
  });
});

test("a UUID in a different case cannot bypass protection of the current session", async () => {
  await withFixture(async (f) => {
    const current = await f.create();
    const app = createSessionManagementTestApp(f);
    const response = await requestAdminMutation(
      app,
      revokeSessions,
      { target: { type: "session", principalSessionId: current.root.userSessionId.toUpperCase() } },
      adminHeaders(current.bearer),
    );
    expect(response.status).toBe(409);
    expect(await f.status(current.bearer)).toBe("resolved");
    expect((await f.resolveChild(current.child)).status).toBe("resolved");
  });
});

test("session revocation without a current principal session returns 409 and persists failure audit", async () => {
  await withFixture(async (f) => {
    const current = await f.create();
    const original = await f.create();
    const app = createSessionManagementTestApp(f, true);

    const response = await requestAdminMutation(
      app,
      revokeSessions,
      { target: { type: "session", principalSessionId: original.root.userSessionId } },
      adminHeaders(current.bearer),
    );
    const body = await readAdminError(response);
    const rows = await getPg().db.query.auditLogs.findMany({ where: { action: "admin.session.revoke" } });
    const targetStatus = await f.status(original.bearer);

    expect(response.status).toBe(409);
    expect(body).toMatchObject({ serviceCode: DirectoryErrorCode.AdminSessionCurrentProtected });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorUserId: f.account.id,
      outcome: "failure",
      targetType: "principal_session",
      targetCode: original.root.userSessionId,
      details: {
        scope: "session",
        changed: false,
        currentPrincipalSessionProtected: true,
        sessions: { userSessionsTerminated: 0, clientSessionsTerminated: 0 },
      },
    });
    expect(targetStatus).toBe("resolved");
  });
});

test("Client session deletion follows the actual commit even when the response is lost", async () => {
  await withFixture(async (f) => {
    const code = f.clientCode("commit");
    await seedClient(getPg().db, {
      clientCode: code,
      clientName: "Commit",
      clientSecret: "test-internal",
      status: ClientStatus.Enable,
    });
    const original = await f.create(f.account.subjectIdentifier, code);
    const { snapshots } = clientSsoManagement(f);
    const warm = await snapshots.client.acquire(code);
    expect(warm.kind).toBe("present");
    const auditFailure = new Error("Injected audit rejection");
    const auditRejected = createClientAdmin(
      {
        clientRepository: createClientRepository(getPg().db),
        uow: createSourceUnitOfWork(getPg().db, f.logger),
        clientCache: createClientCacheInvalidationRuntime({ redis: f.redis, logger: f.logger }),
        createCredential: () => {
          throw new Error("Deletion cannot rotate credentials");
        },
        revokeClientSessionsByClientCode,
      },
      (tx) => ({
        ...bindClientAdminTransaction(tx),
        auditService: {
          async recordAuditLog() {
            throw auditFailure;
          },
        },
      }),
    );
    expect(await captureRejection(auditRejected.deleteClient(code))).toBe(auditFailure);
    const rolledBack = await getPg().db.query.clients.findFirst({ where: { clientCode: code } });
    expect(rolledBack?.isDelete).toBe(false);
    expect(await snapshots.client.acquire(code)).toEqual(warm);
    expect((await f.resolveChild(original.child)).status).toBe("resolved");
    const unknownCommit = new Error("Injected response loss after real PostgreSQL commit");
    const uncertainDb = new Proxy(getPg().db, {
      get(target, property, receiver) {
        if (property === "transaction") {
          return async (
            callback: Parameters<typeof target.transaction>[0],
            options?: Parameters<typeof target.transaction>[1],
          ) => {
            await target.transaction(callback, options);
            throw unknownCommit;
          };
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const uncertain = clientSsoManagement(f, { db: uncertainDb });
    const outcome = await captureRejection(uncertain.management.deleteClient(code));
    expect(outcome).toBe(unknownCommit);
    const committed = await getPg().db.query.clients.findFirst({ where: { clientCode: code } });
    expect(committed?.isDelete).toBe(true);
    expect(await snapshots.client.acquire(code)).toEqual(warm);
    expect((await f.resolveChild(original.child)).status).toBe("missing");
  });
});
