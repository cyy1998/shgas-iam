import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { AdminMutationCommittedError } from "@backend/directory/admin/mutation";
import { GenericClientRuntimeDtoSchema, toGenericClientRuntimeDto } from "@backend/directory/domain/client";
import { createEndEmployment } from "@backend/directory/employment/admin-commands";
import { createClientSnapshots } from "@backend/identity/client-snapshot/composition";
import {
  createGenericClientCache,
  createGenericClientCacheInvalidation,
} from "@backend/identity/client-snapshot/generic-cache";
import { createLoginRestriction } from "@backend/identity/login-restriction/login-restriction";
import { createRedisLoginRestrictionStore } from "@backend/identity/login-restriction/redis-login-restriction-store";
import {
  type CapturedSession,
  type ClientSession,
  SessionStorageError,
  type UserSession,
} from "@backend/identity/session-kernel";
import { createSessionRedisTestScope } from "@backend/identity/session-kernel/testing";
import type { SubjectAccessOperation } from "@backend/identity/subject-access";
import {
  createSubjectAccessBarrier,
  requireSubjectAccessOperation,
  SubjectAccessUnavailableError,
} from "@backend/identity/subject-access";
import { createSubjectAccessLifecycle } from "@backend/identity/subject-access/lifecycle";
import { createRedisSubjectAccessStore, createSubjectAccessBootstrap } from "@backend/identity/subject-access/redis";
import type { DbClient } from "@backend/platform/db";
import { createClientSnapshotRepository } from "@backend/platform/db/client-snapshot";
import { clientDelegations, users } from "@backend/platform/db/schema/public";
import { createSubjectAccessTransitionRepository } from "@backend/platform/db/subject-access-transition";
import { seedClient, seedEmployment, seedUser, useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedOrganization, seedPosition, seedRole } from "@backend/platform/db/testing/seed";
import createApp from "@backend/platform/http/core/create-app";
import { createRouter } from "@backend/platform/http/core/create-router";
import type { TierMiddleware } from "@backend/platform/http/core/define-config";
import { createErrorHandler } from "@backend/platform/http/middlewares/error-handler";
import { SystemLogEvent } from "@backend/platform/runtime/logger";
import { createUnitOfWork, mapUnitOfWork } from "@backend/platform/unit-of-work";
import appConfig from "@backend/surfaces/admin/app.config";
import { createAdminApiRepositories } from "@backend/surfaces/admin/composition/repositories";
import { createRootSecurityComposition } from "@backend/surfaces/admin/composition/root-security";
import { createClientSsoSnapshotManagement } from "@backend/surfaces/admin/composition/services/client-sso-snapshots";
import { createAdminApiUnitOfWork } from "@backend/surfaces/admin/composition/tx";
import { createAdminApiUseCases } from "@backend/surfaces/admin/composition/use-cases";
import { createEndEmploymentDependencies } from "@backend/surfaces/admin/composition/use-cases/end-employment";
import { router } from "@backend/surfaces/admin/lib/trpc";
import {
  SessionManagementRevokeSessionsInputSchema,
  SessionManagementSessionListResultVoSchema,
} from "@backend/surfaces/admin/routes/admin/session-management/session-management.schema";
import { createTrpcRoute } from "@backend/surfaces/admin/routes/trpc/trpc.index";
import { createAuditRepository } from "@backend/surfaces/admin/services/audit/audit.repository";
import { createAdminAuditService } from "@backend/surfaces/admin/services/audit/audit.service";
import { createClientRepository } from "@backend/surfaces/admin/services/client/client.repository";
import { createClientService } from "@backend/surfaces/admin/services/client/client.service";
import { createClientSsoRepository } from "@backend/surfaces/admin/services/client-sso/client-sso.repository";
import { createClientSsoService } from "@backend/surfaces/admin/services/client-sso/client-sso.service";
import { AdminLoginStateAuditFailedAfterEffectError } from "@backend/surfaces/admin/services/session-management/session-management.error";
import { AdminSessionRevokeResultSchema } from "@backend/surfaces/admin/services/session-management/session-management.schema";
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
  ClientSsoProtocol,
  ClientStatus,
  CommonErrorCode,
  EmploymentStatus,
  OidcClientType,
  OidcScope,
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
import { Hono } from "hono";
import pino from "pino";

const getPg = useDrizzlePostgresTestHarness();
const getRedis = useExclusiveRedisTestHarness();

async function fixture(options: { capturedExecutionError?: SessionStorageError } = {}) {
  const { url, registerStopExecutor } = getRedis();
  const scope = await createSessionRedisTestScope(url, {}, registerStopExecutor);
  const closeKernel = () => scope.close();
  let closeBarrier: (() => Promise<void>) | undefined;
  let closing: Promise<void> | undefined;
  function close() {
    closing ??= runWithOwnedTestResources(async (lifecycle) => {
      lifecycle.registerCleanup(closeKernel);
      if (closeBarrier) lifecycle.registerCleanup(closeBarrier);
    });
    return closing;
  }
  try {
    const kernel = scope.createFactoryForOperations<SubjectAccessOperation>(requireSubjectAccessOperation);
    const capturedExecutionError = options.capturedExecutionError;
    const compositionKernel =
      capturedExecutionError === undefined
        ? kernel
        : {
            ...kernel,
            forOperation(operation: SubjectAccessOperation) {
              return {
                ...kernel.forOperation(operation),
                async executeCapturedSessions() {
                  throw capturedExecutionError;
                },
              };
            },
          };
    const account = await seedUser(getPg().db, {
      username: `root-${randomUUID()}`,
      name: "Root Security",
      userType: UserType.Formal,
      status: UserStatus.Enable,
      password: "old-hash",
    });
    const repositories = createAdminApiRepositories(getPg().db);
    const auditService = createAdminAuditService({ auditRepository: repositories.audit });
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
    const unitOfWork = createAdminApiUnitOfWork({
      db: getPg().db,
      logger,
      clock: { nowDate: () => new Date() },
      organizationDocumentJobProducer: {
        async enqueueOutboxEntries() {
          return { enqueued: 0 };
        },
      },
      userDocumentJobProducer,
    });
    let failAudit = false;
    let unavailable = false;
    const barrierScope = await getRedis().openScope("admin-api", ["redis", "observer"]);
    closeBarrier = () => barrierScope.close();
    const clock = { nowDate: () => new Date() };
    const random = { uuid: randomUUID };
    const keyPrefix = `${barrierScope.clientCode("subject-access")}:`;
    const bootstrap = createSubjectAccessBootstrap({ redis: barrierScope.clients.redis, random, keyPrefix });
    const barrier = createSubjectAccessBarrier({
      clock,
      random,
      store: createRedisSubjectAccessStore({ redis: barrierScope.clients.redis, keyPrefix }),
    });
    const subjectAccessLifecycle = createSubjectAccessLifecycle({
      barrier,
      random,
      logger,
      transitionIntent: createSubjectAccessTransitionRepository(getPg().db),
    });
    const loginRestriction = createLoginRestriction({
      clock: { now: Date.now },
      random,
      store: createRedisLoginRestrictionStore({ redis: barrierScope.clients.redis }),
    });
    const candidate = createRootSecurityComposition({
      kernel: compositionKernel,
      barrier: {
        async readCommittedTransitionId(subjectIdentifier) {
          if (unavailable) throw new SubjectAccessUnavailableError();
          return await barrier.readCommittedTransitionId(subjectIdentifier);
        },
      },
      config: { allowedClientCodes: ["iam-admin"] },
      user: {
        userRepository: repositories.user,
        customAttributeDefinitions: repositories.customAttribute,
        employmentRepository: repositories.employment,
        roleRepository: repositories.role,

        roleAssignmentResolver: { resolveEffectiveRoles: async () => new Map() },
        passwordHasher: { hashPassword: async (value) => `hash:${value}` },
        random: { uuid: randomUUID, password: () => "New-Password-183" },
        subjectAccessLifecycle,
        uow: mapUnitOfWork(unitOfWork, (tx) => ({
          userRepository: tx.repositories.user,
          customAttributeDefinitions: tx.repositories.customAttribute,
          auditService: tx.auditService,
          subjectAccessMutation: tx.subjectAccessMutation,
          userDocumentInvalidation: tx.userDocumentInvalidation,
        })),
      },
      sessions: {
        users: repositories.user,
        logger,
        loginRestrictions: loginRestriction,
        audit: {
          async recordAuditLog(input) {
            if (failAudit) throw new Error("Audit unavailable");
            await auditService.recordAuditLog(input);
          },
        },
      },
    });
    async function create(subjectIdentifier = account.subjectIdentifier, clientId = "client") {
      await bootstrap.seedMany([{ subjectIdentifier, state: "enabled" }], clock.nowDate());
      return await candidate.operations.run(async (operation) => {
        const permission = await operation.acquireForAuthentication(subjectIdentifier);
        const root = await kernel.forOperation(operation).createUserSession({
          subjectIdentifier,
          subjectContext: operation.getSubjectContext(permission),
          amr: ["pwd"],
        });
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
    const useCases = createAdminApiUseCases({
      endEmployment: createEndEmployment(
        createEndEmploymentDependencies({
          db: getPg().db,
          clock,
          logger,
          jobProducer: userDocumentJobProducer,
        }),
      ),
      clock,
      sessionRevocation: candidate.lifecycleRevocation,
      subjectAccessLifecycle,
      unitOfWork,
      userReader: repositories.user,
    });
    return {
      ...candidate,
      useCases,
      barrier,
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
      setFailAudit() {
        failAudit = true;
      },
      setUnavailable() {
        unavailable = true;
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

async function withFixture(
  run: (session: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
  options?: Parameters<typeof fixture>[0],
) {
  return await runWithOwnedTestResources(async (lifecycle) => {
    const session = await fixture(options);
    lifecycle.registerCleanup(session.scope.close);
    await run(session);
  });
}

function createSessionManagementTestApp(f: Awaited<ReturnType<typeof fixture>>, omitPrincipalSession = false) {
  const middlewares: TierMiddleware[] = [f.authentication.adminAuthenticationHandler];
  if (omitPrincipalSession) {
    middlewares.push(async (c, next) => {
      c.set("principalSessionId", undefined);
      await next();
    });
  }

  const authorizedRoutes = createRouter();
  addTestAdminAuthorizationMiddleware(authorizedRoutes);
  authorizedRoutes.route(
    "/",
    createTrpcRoute(
      router({ admin: router({ sessionManagement: f.sessionManagementAdapter.sessionManagementAdminRouter }) }),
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
  { db = getPg().db, clientCache = createGenericClientCacheInvalidation({ redis: f.redis }) } = {},
) {
  return createClientSsoSnapshotManagement({
    db,
    clientCache,
    redis: f.redis,
    logger: f.logger,
    sessionTermination: f.lifecycleRevocation,
  });
}

function authenticatedApp(f: RootSecurityFixture, roles = ["iam:admin"]) {
  const app = new Hono();
  app.onError(createErrorHandler(f.logger));
  app.use("*", f.authentication.adminAuthenticationHandler);
  addTestAdminAuthorizationMiddleware(app, roles);
  return app;
}

function adminHeaders(bearer: string) {
  return { Client: "iam-admin", Cookie: `global_session=${bearer}` };
}

function actorFor(f: RootSecurityFixture, current: UserSession) {
  return { actorUserId: f.account.id, principalSessionId: current.userSessionId };
}

function capturedRoot(root: UserSession): CapturedSession {
  return {
    kind: "userSession",
    id: root.userSessionId,
    instance: root.instance,
    userSessionId: root.userSessionId,
    subjectIdentifier: root.subjectIdentifier,
  };
}

async function requestCapturedRevoke(
  app: ReturnType<typeof createSessionManagementTestApp>,
  bearer: string,
  target: CapturedSession,
) {
  return await requestAdminMutation(
    app,
    revokeSessions,
    { target: { type: "captured", targets: [target] } },
    adminHeaders(bearer),
  );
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
        generation: "unified",
        currentPrincipalSessionExcluded: true,
        sessions: {
          userSessionsTerminated: 1,
          clientSessionsTerminated: 2,
          excluded: 1,
          failed: 0,
          unknown: 0,
        },
      },
    });
    const statuses = [await f.status(current.bearer), await f.status(other.bearer)];
    expect(statuses).toEqual(["resolved", "terminated"]);
    const later = await f.create();
    const reset = await f.user.resetPasswordByUsername(f.account.username, audit);
    expect(reset).toMatchObject({
      changed: true,
      result: "New-Password-183",
      sessions: {
        userSessionsTerminated: 1,
        clientSessionsTerminated: 1,
        excluded: 1,
        failed: 0,
        unknown: 0,
      },
    });
    const finalStatuses = [await f.status(current.bearer), await f.status(later.bearer)];
    expect(finalStatuses).toEqual(["resolved", "terminated"]);
    const updated = await getPg().db.query.users.findFirst({ where: { id: f.account.id } });
    expect(updated?.password).toBe("hash:New-Password-183");
    const audits = await getPg().db.query.auditLogs.findMany({ where: { targetId: f.account.id } });
    expect(audits.map((row) => row.action)).toContain("admin.user.reset_password");
    expect(audits.filter((row) => row.action === "admin.session.revoke_user")).toHaveLength(2);
  });
});

test.each(["revoke", "password"])(
  "self %s preserves uncertain after-effect audit classification when no termination is confirmed",
  async (command) => {
    await withFixture(async (f) => {
      const current = await f.create();
      const audit = { actorType: "admin" as const, ...actorFor(f, current.root) };
      f.scope.failNext("revoke", true);
      f.setFailAudit();
      const failure = await captureRejection(
        command === "revoke"
          ? f.sessionManagement.revokeSessions(
              { target: { type: "user", userId: f.account.id } },
              actorFor(f, current.root),
              audit,
            )
          : f.user.resetPasswordByUsername(f.account.username, audit),
      );
      expect(failure).toBeInstanceOf(
        command === "revoke" ? AdminLoginStateAuditFailedAfterEffectError : AdminMutationCommittedError,
      );
      expect(f.errorLogs).toContainEqual(
        expect.objectContaining({
          changed: false,
          effectMayHaveOccurred: true,
          sessions: {
            userSessionsTerminated: 0,
            clientSessionsTerminated: 0,
            excluded: 1,
            failed: 0,
            unknown: 1,
          },
        }),
      );
      expect(await f.status(current.bearer)).toBe("resolved");
      const child = await f.resolveChild(current.child);
      expect(child.status).toBe("terminated");
      const account = await getPg().db.query.users.findFirst({ where: { id: f.account.id } });
      expect(account?.password).toBe(command === "password" ? "hash:New-Password-183" : "old-hash");
    });
  },
);

test("formal password reset reports committed failure when session after-effect audit fails", async () => {
  await withFixture(async (f) => {
    const current = await f.create();
    const other = await f.create();
    f.setFailAudit();
    const failure = await captureRejection(
      f.user.resetPasswordByUsername(f.account.username, {
        actorType: "admin",
        actorUserId: f.account.id,
        principalSessionId: current.root.userSessionId,
      }),
    );
    expect(failure).toBeInstanceOf(AdminMutationCommittedError);
    const updated = await getPg().db.query.users.findFirst({ where: { id: f.account.id } });
    expect(updated?.password).toBe("hash:New-Password-183");
    const statuses = [await f.status(current.bearer), await f.status(other.bearer)];
    expect(statuses).toEqual(["resolved", "terminated"]);
  });
});

test("formal Admin authentication accepts candidate roots and preserves Cookie on unknown permission", async () => {
  await withFixture(async (f) => {
    const root = await f.create();
    const app = new Hono();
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
    const rootWithoutProfile = await f.create(randomUUID());
    const app = createSessionManagementTestApp(f);

    const response = await app.request(`/rpc/${revokeSessions}`, {
      method: "POST",
      headers: { Client: "iam-admin", Authorization: rootWithoutProfile.bearer },
    });

    expect(response.status).toBe(401);
    expect(response.headers.getSetCookie()).toEqual([]);
  });
});

test("Admin tRPC serializes only unified counts after real root authentication and password commit", async () => {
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
      generation: "unified",
      currentPrincipalSessionExcluded: true,
      sessions: {
        userSessionsTerminated: 1,
        clientSessionsTerminated: 2,
        excluded: 1,
        failed: 0,
        unknown: 0,
      },
    });
    const reset = await requestAdminMutation(
      app,
      "admin.user.resetPassword",
      { username: f.account.username },
      headers,
    );
    expect(reset.status).toBe(200);
    expect(await readAdminResult(reset)).toMatchObject({
      changed: true,
      result: "New-Password-183",
      sessions: { excluded: 1 },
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

test("lists both neutral record types and retries only original uncertain instances", async () => {
  await withFixture(async (f) => {
    const current = await f.create();
    const targetUser = await seedUser(getPg().db, {
      username: `target-${randomUUID()}`,
      name: "Disabled target",
      userType: UserType.Formal,
      status: UserStatus.Enable,
    });
    const original = await f.create(targetUser.subjectIdentifier);
    await getPg().db.update(users).set({ status: UserStatus.Disable }).where(eq(users.id, targetUser.id));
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
      result: [{ record: { kind: "userSession" }, user: { accountStatus: "ended" } }],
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
    f.scope.failNext("revoke", true);
    const first = await revoke({ type: "captured", targets: [children.result[0]!.record!.identity] });
    expect(first).toMatchObject({
      changed: false,
      result: {
        generation: "unified",
        sessions: { clientSessionsTerminated: 0, unknown: 1 },
        artifactCleanup: { attempted: 0, succeeded: 0, failed: 0 },
      },
    });
    if (!("sessions" in first.result) || !first.result.batch) throw new Error("Missing batch");
    expect(first.result.batch.unfinished).toHaveLength(1);
    const later = await f.operations.run(async (operation) => {
      const sessions = f.kernel.forOperation(operation);
      const root = await sessions.resolveUserSession(original.bearer);
      if (root.status !== "resolved") throw new Error("Original root missing");
      const child = await sessions.openClientSession(root.value, { clientId: "client", protocol: "oidc" });
      if (child.status !== "created") throw new Error("Expected replacement relationship");
      return child.value.clientSession;
    });
    expect(later.clientSessionId).not.toBe(original.child.clientSessionId);
    const retry = await revoke({ type: "captured", targets: first.result.batch.unfinished });
    expect(retry).toMatchObject({
      changed: false,
      result: {
        batch: { results: [{ status: "already_terminated" }], unfinished: [] },
        sessions: { unknown: 0 },
      },
    });
    expect((await f.resolveChild(later)).status).toBe("resolved");
    const auditRows = await getPg().db.query.auditLogs.findMany({ where: { action: "admin.session.revoke" } });
    expect(auditRows.length).toBeGreaterThanOrEqual(2);
    expect(auditRows.some((row) => row.targetType === "session_batch" && row.targetCode === null)).toBe(true);
    const storedDetails = JSON.stringify(
      auditRows.filter((row) => row.targetType === "session_batch").map((row) => row.details),
    );
    expect(storedDetails).not.toContain(original.child.clientSessionId);
    expect(storedDetails).not.toContain(current.root.userSessionId);
  });
});

test("neutral inventory fails on damaged records and a missing inventory never restores a terminated root", async () => {
  await withFixture(async (f) => {
    const current = await f.create();
    const other = await f.create();
    const actor = actorFor(f, current.root);
    const page = await f.sessionManagement.listSessions({ pageNum: 1, pageSize: 1 }, actor);
    expect(page.total).toBe(2);
    expect(page.result).toHaveLength(1);
    const target = page.result[0]!.record!.identity;
    const restore = await f.scope.corruptRecord(target);
    const failed = await captureRejection(f.sessionManagement.listSessions({ pageNum: 1, pageSize: 1 }, actor));
    expect(failed).toBeInstanceOf(Error);
    await restore();
    await f.scope.forgetInventory("userSession");
    const incomplete = await f.sessionManagement.listSessions({ pageNum: 1, pageSize: 20 }, actor);
    expect(incomplete.total).toBe(0);
    await f.sessionManagement.revokeSessions(
      { target: { type: "session", principalSessionId: other.root.userSessionId } },
      actor,
      { actorType: "admin", actorUserId: f.account.id },
    );
    const status = await f.status(other.bearer);
    expect(status).toBe("terminated");
  });
});

test("delegation-blocked User deletion restores real access and preserves both session kinds", async () => {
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
    const barrierBefore = await f.barrier.read(f.account.subjectIdentifier);
    const failure = await captureRejection(f.user.deleteUser(f.account.username));
    expect(failure).toMatchObject({ code: "USER.HAS_OPEN_CLIENT_DELEGATION", httpStatus: 409 });
    const barrierAfter = await f.barrier.read(f.account.subjectIdentifier);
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
      await operation.acquireForSession({
        subjectIdentifier: f.account.subjectIdentifier,
        subjectContext: original.root.subjectContext,
        principalSessionId: original.root.userSessionId,
      });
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
  "real account %s commits PostgreSQL and terminates only its original generation",
  async (command) => {
    await withFixture(async (f) => {
      const original = await f.create();
      const audit = { actorType: "admin" as const, actorUserId: f.account.id };
      const prepared = await f.lifecycleRevocation.prepareUserSessionRevocation({
        userId: f.account.id,
        subjectIdentifier: f.account.subjectIdentifier,
        reason: "user_disabled",
      });
      if (command === "disable") {
        await f.user.updateUserStatus(f.account.username, UserStatus.Disable, audit);
      } else if (command === "delete") {
        await f.user.deleteUser(f.account.username, audit);
      } else {
        await f.useCases.employment.resignUser.execute({ username: f.account.username }, { auditContext: audit });
      }
      const committed = await getPg().db.query.users.findFirst({ where: { id: f.account.id } });
      expect(command === "delete" ? committed?.isDelete : committed?.status === UserStatus.Disable).toBe(true);
      expect(await f.status(original.bearer)).toBe("terminated");
      const auditRows = await getPg().db.query.auditLogs.findMany({ where: { targetId: f.account.id } });
      expect(auditRows.length).toBeGreaterThan(0);
      // Test-owned source restoration creates a fresh access generation; it is not a production restore workflow.
      await getPg()
        .db.update(users)
        .set({ status: UserStatus.Enable, isDelete: false })
        .where(eq(users.id, f.account.id));
      const transition = await f.barrier.beginBlocking(f.account.subjectIdentifier);
      await f.barrier.prepareRepair(transition, "enabled");
      await f.barrier.finalize(transition, "enabled");
      const newer = await f.create();
      await prepared.revoke({});
      expect(await f.status(newer.bearer)).toBe("resolved");
    });
  },
);

test("real resignation no-op retries original residual sessions after an unconfirmed first effect", async () => {
  await withFixture(async (f) => {
    const original = await f.create();
    f.scope.failNext("revoke");
    await f.useCases.employment.resignUser.execute(
      { username: f.account.username },
      { auditContext: { actorType: "admin", actorUserId: f.account.id } },
    );
    expect(await f.status(original.bearer)).toBe("resolved");
    const retried = await f.useCases.employment.resignUser.execute(
      { username: f.account.username },
      { auditContext: { actorType: "admin", actorUserId: f.account.id } },
    );
    expect(retried.changed).toBe(false);
    expect(await f.status(original.bearer)).toBe("terminated");
  });
});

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
    const source = createClientSnapshotRepository(getPg().db);
    const reads = { client: 0, credential: 0 };
    const probe = createClientSnapshots({
      redis: f.redis,
      source: {
        async loadClient(value) {
          reads.client++;
          return source.loadClient(value);
        },
        async loadCredential(value) {
          reads.credential++;
          return source.loadCredential(value);
        },
      },
    });
    const failure = await captureRejection(management.service.deleteClient(code));
    expect(failure).toMatchObject({ code: DirectoryErrorCode.ClientHasRole, httpStatus: 409 });
    const after = await getPg().db.query.clients.findMany({ where: { clientCode: code } });
    const audits = await getPg().db.query.auditLogs.findMany({ where: { targetCode: code } });
    expect(after).toEqual([client]);
    expect(audits).toEqual([]);
    const observed = await probe.client.acquire(code);
    const observedCredential = await probe.credential.acquire(code);
    expect(observed).toEqual(warm);
    expect(observedCredential).toEqual(credential);
    expect(reads).toEqual({ client: 0, credential: 0 });
    expect((await f.resolveChild(original.child)).status).toBe("resolved");
  });
});

test.each(["confirmed", "unknown"] as const)(
  "Internal API Secret rotation with %s COMMIT clears both keys",
  async (commit) => {
    await withFixture(async (f) => {
      const code = f.clientCode("internal-credential");
      await seedClient(getPg().db, {
        clientCode: code,
        clientName: "Independent credentials",
        clientSecret: "original-internal-secret",
      });
      const clientCache = createGenericClientCacheInvalidation({ redis: f.redis });
      const { management, snapshots } = clientSsoManagement(f, { clientCache });
      await management.service.selectProtocol(code, {
        protocol: ClientSsoProtocol.Oidc,
        clientType: OidcClientType.Confidential,
        redirectUris: ["https://client.example/callback"],
        postLogoutRedirectUris: [],
        allowedScopes: [OidcScope.OpenId],
      });
      await management.service.setEnabled(code, true);
      const before = await getPg().db.query.clients.findFirst({ where: { clientCode: code } });
      if (!before) throw new Error("Client fixture missing");
      const original = await f.create(f.account.subjectIdentifier, code);
      const credentialBefore = await snapshots.credential.acquire(code);
      expect(credentialBefore.kind).toBe("present");
      const genericCache = createGenericClientCache({
        redis: f.redisObserver,
        schema: GenericClientRuntimeDtoSchema,
        source: {
          async getClientByCode(clientCode) {
            const row = await createClientRepository(getPg().db).getAnyClientByCode(clientCode);
            return row ? toGenericClientRuntimeDto(row) : null;
          },
          async getClientBySecret(secret) {
            const row = await getPg().db.query.clients.findFirst({ where: { clientSecret: secret } });
            return row ? toGenericClientRuntimeDto(row) : null;
          },
        },
      });
      const beforeRotation = await genericCache.getClientByCode(code);
      expect(beforeRotation).toMatchObject({ clientSecret: "original-internal-secret" });
      await f.redis.set("cache:client:secret:rotated-internal-secret", "stale-new-alias");
      const commitFailure = new Error("COMMIT acknowledgement lost");
      const service = createClientService({
        clientRepository: createClientRepository(getPg().db),
        clientCache,
        clientRuntimeInvalidation: snapshots,
        clientMutationLogger: f.logger,
        management: management.service,
        uow: createUnitOfWork({
          db:
            commit === "confirmed"
              ? getPg().db
              : {
                  async transaction<T>(work: (tx: DbClient) => Promise<T>): Promise<T> {
                    await getPg().db.transaction(work);
                    throw commitFailure;
                  },
                },
          logger: f.logger,
          createTxPorts: (tx) => ({
            clientRepository: createClientRepository(tx),
            auditService: createAdminAuditService({ auditRepository: createAuditRepository(tx) }),
          }),
        }),
      });

      const [result] = await Promise.allSettled([
        service.updateClientById({ id: before.id, clientSecret: "rotated-internal-secret" }),
      ]);
      expect(result).toEqual(
        commit === "confirmed"
          ? { status: "fulfilled", value: { changed: true, result: null } }
          : { status: "rejected", reason: commitFailure },
      );
      const invalidated = await f.redisObserver.mget(
        `cache:client:code:${code}`,
        "cache:client:secret:original-internal-secret",
        "cache:client:secret:rotated-internal-secret",
      );
      const oldSecret = await genericCache.getClientBySecret("original-internal-secret");
      const newSecret = await genericCache.getClientBySecret("rotated-internal-secret");
      expect(invalidated).toEqual([null, null, null]);
      expect(oldSecret).toBeNull();
      expect(newSecret).toMatchObject({ clientCode: code });
      const after = await getPg().db.query.clients.findMany({ where: { clientCode: code } });
      expect(after).toEqual([{ ...before, clientSecret: "rotated-internal-secret", updateTime: expect.any(Date) }]);
      const credentialAfter = await snapshots.credential.acquire(code);
      expect(credentialAfter).toEqual(credentialBefore);
      const rootAfter = await f.operations.run((operation) =>
        f.kernel.forOperation(operation).resolveUserSession(original.bearer),
      );
      const childAfter = await f.resolveChild(original.child);
      expect(rootAfter).toMatchObject({ status: "resolved", value: { userSession: original.root } });
      expect(childAfter).toMatchObject({ status: "resolved", value: { clientSession: original.child } });
    });
  },
);

test.each(["disable", "delete"] as const)(
  "a committed Client %s invalidates both generic Redis keys",
  async (operation) => {
    await withFixture(async (f) => {
      const code = f.clientCode(operation);
      const secret = `internal-${code}`;
      await seedClient(getPg().db, { clientCode: code, clientName: code, clientSecret: secret, extAttributes: {} });
      const keys = [`cache:client:code:${code}`, `cache:client:secret:${secret}`] as const;
      await f.redis.mset(keys[0], "old-code", keys[1], "old-secret");
      const { management } = clientSsoManagement(f);

      const result = await (operation === "disable"
        ? management.service.save(code, { status: ClientStatus.Disable })
        : management.service.deleteClient(code));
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
      await management.service.save(code, patch);
      expect((await f.resolveChild(original.child)).status).toBe("resolved");
    }
    const app = authenticatedApp(f);
    mountAdminRpc(app, { clientSso: management.trpc });
    const headers = adminHeaders(other.bearer);
    f.scope.failNext("revoke");
    const unknown = await requestAdminMutation(app, "admin.clientSso.delete", { clientCode: code }, headers);
    expect(unknown.status).toBe(500);
    const deleted = await getPg().db.query.clients.findFirst({ where: { clientCode: code } });
    expect(deleted?.isDelete).toBe(true);
    const retry = await requestAdminMutation(app, "admin.clientSso.delete", { clientCode: code }, headers);
    expect(retry.status).toBe(200);
    expect(await readAdminResult(retry)).toMatchObject({ changed: false, result: null });
    const after = await f.resolveChild(original.child);
    const otherAfter = await f.resolveChild(other.child);
    expect(after.status).toBe("terminated");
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

test("captured revocation without a current principal session returns 409 and persists failure audit", async () => {
  await withFixture(async (f) => {
    const current = await f.create();
    const original = await f.create();
    const app = createSessionManagementTestApp(f, true);

    const response = await requestCapturedRevoke(app, current.bearer, capturedRoot(original.root));
    const body = await readAdminError(response);
    const rows = await getPg().db.query.auditLogs.findMany({ where: { action: "admin.session.revoke" } });
    const targetStatus = await f.status(original.bearer);

    expect(response.status).toBe(409);
    expect(body).toMatchObject({ serviceCode: DirectoryErrorCode.AdminSessionCurrentProtected });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorUserId: f.account.id,
      outcome: "failure",
      targetType: "session_batch",
      targetCode: null,
      details: {
        scope: "session",
        changed: false,
        currentPrincipalSessionProtected: true,
        sessions: { userSessionsTerminated: 0, clientSessionsTerminated: 0, failed: 0, unknown: 0 },
      },
    });
    expect(targetStatus).toBe("resolved");
  });
});

test("captured revocation returns 503 when batch execution throws before reaching any target", async () => {
  await withFixture(
    async (f) => {
      const current = await f.create();
      const original = await f.create();
      const app = createSessionManagementTestApp(f);

      const response = await requestCapturedRevoke(app, current.bearer, capturedRoot(original.root));
      const body = await readAdminError(response);
      const rows = await getPg().db.query.auditLogs.findMany({ where: { action: "admin.session.revoke" } });
      const targetStatus = await f.status(original.bearer);

      expect(response.status).toBe(503);
      expect(body).toMatchObject({ serviceCode: DirectoryErrorCode.AdminLoginStateUnavailable });
      expect(rows).toEqual([]);
      expect(targetStatus).toBe("resolved");
    },
    { capturedExecutionError: new SessionStorageError("failed") },
  );
});

test.each([
  { status: "unknown", code: DirectoryErrorCode.AdminLoginStateAuditFailedAfterEffect, targetStatus: "terminated" },
  { status: "failed", code: CommonErrorCode.InternalError, targetStatus: "resolved" },
] as const)(
  "captured revocation classifies audit failure after a $status result",
  async ({ status, code, targetStatus }) => {
    await withFixture(async (f) => {
      const current = await f.create();
      const original = await f.create();
      const app = createSessionManagementTestApp(f);
      const target = capturedRoot(original.root);
      const restore = status === "failed" ? await f.scope.corruptRecord(target) : undefined;
      if (status === "unknown") f.scope.failNext("revoke", true);
      f.setFailAudit();

      let response: Response;
      try {
        response = await requestCapturedRevoke(app, current.bearer, target);
      } finally {
        if (restore) await restore();
      }
      const body = await readAdminError(response);
      const actualTargetStatus = await f.status(original.bearer);
      const logs = f.errorLogs.filter((log) => log.event === SystemLogEvent.AdminLoginStateAuditFailedAfterEffect);

      expect(response.status).toBe(500);
      expect(body).toMatchObject({ serviceCode: code });
      expect(actualTargetStatus).toBe(targetStatus);
      if (status === "unknown") {
        expect(logs).toHaveLength(1);
        expect(logs[0]).toMatchObject({
          targetScope: "captured",
          changed: false,
          effectMayHaveOccurred: true,
          sessions: { failed: 0, unknown: 1 },
        });
      } else {
        expect(logs).toEqual([]);
      }
    });
  },
);

test("captured batches distinguish missing, replaced, failed, terminated and current-root exclusion", async () => {
  await withFixture(async (f) => {
    const current = await f.create();
    const missing = await f.create();
    const replaced = await f.create();
    const broken = await f.create();
    const actor = actorFor(f, current.root);
    const children = await f.sessionManagement.listSessions({ pageNum: 1, pageSize: 20, kind: "clientSession" }, actor);
    const roots = await f.sessionManagement.listSessions({ pageNum: 1, pageSize: 20, kind: "userSession" }, actor);
    const identity = (id: string) => {
      const record = [...children.result, ...roots.result].find((row) => row.record?.identity.id === id)?.record;
      if (!record) throw new Error("Identity missing");
      return record.identity;
    };
    const missingIdentity = identity(missing.child.clientSessionId);
    const replacedIdentity = identity(replaced.child.clientSessionId);
    const brokenIdentity = identity(broken.child.clientSessionId);
    const currentIdentity = identity(current.child.clientSessionId);
    await f.scope.removeRecord(missingIdentity);
    await f.scope.replaceInstance(replacedIdentity);
    const restore = await f.scope.corruptRecord(brokenIdentity);
    const result = await f.sessionManagement.revokeSessions(
      {
        target: {
          type: "captured",
          targets: [
            identity(current.root.userSessionId),
            missingIdentity,
            replacedIdentity,
            brokenIdentity,
            currentIdentity,
          ],
        },
      },
      actor,
      { actorType: "admin", actorUserId: f.account.id },
    );
    expect(result).toMatchObject({
      changed: true,
      result: {
        sessions: {
          userSessionsTerminated: 0,
          clientSessionsTerminated: 1,
          excluded: 1,
          failed: 1,
          unknown: 0,
        },
        batch: {
          results: [
            { status: "excluded" },
            { status: "missing" },
            { status: "replaced" },
            { status: "failed" },
            { status: "terminated" },
          ],
          unfinished: [brokenIdentity],
        },
      },
    });
    await restore();
    expect(await f.status(current.bearer)).toBe("resolved");
  });
});

test("Client deletion audit rollback and unknown COMMIT preserve their true PostgreSQL and Redis outcomes", async () => {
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
    const auditRejected = createClientSsoService({
      client: createClientSsoRepository(getPg().db),
      uow: createUnitOfWork({
        db: getPg().db,
        logger: f.logger,
        createTxPorts: (tx) => ({
          client: createClientSsoRepository(tx),
          audit: {
            async recordAuditLog() {
              throw auditFailure;
            },
          },
        }),
      }),
      invalidation: snapshots,
      logger: f.logger,

      credentials: {
        create: () => {
          throw new Error("Deletion cannot rotate credentials");
        },
      },
      sessionTermination: f.lifecycleRevocation,
    });
    expect(await captureRejection(auditRejected.deleteClient(code))).toBe(auditFailure);
    const rolledBack = await getPg().db.query.clients.findFirst({ where: { clientCode: code } });
    expect(rolledBack?.isDelete).toBe(false);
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
    const outcome = await captureRejection(uncertain.management.service.deleteClient(code));
    expect(outcome).toBe(unknownCommit);
    expect(outcome).not.toBeInstanceOf(AdminMutationCommittedError);
    const committed = await getPg().db.query.clients.findFirst({ where: { clientCode: code } });
    expect(committed?.isDelete).toBe(true);
    const invalidated = await snapshots.client.acquire(code);
    expect(invalidated.kind).toBe("absent");
    expect((await f.resolveChild(original.child)).status).toBe("resolved");
  });
});

test("an unfinished batch retries distinct captured sessions without expanding to newer sessions", async () => {
  await withFixture(async (f) => {
    const current = await f.create();
    const target = await f.create();
    const actor = actorFor(f, current.root);
    const audit = { actorType: "admin" as const, actorUserId: f.account.id };
    f.scope.failNext("revoke", false, 2);
    const uncertain = await f.sessionManagement.revokeSessions(
      { target: { type: "session", principalSessionId: target.root.userSessionId } },
      actor,
      audit,
    );
    if (!("sessions" in uncertain.result) || !uncertain.result.batch) throw new Error("Missing batch");
    expect(uncertain).toMatchObject({
      changed: false,
      result: { sessions: { userSessionsTerminated: 0, clientSessionsTerminated: 0, unknown: 2 } },
    });
    expect(uncertain.result.batch.unfinished).toHaveLength(2);
    const retryInput = SessionManagementRevokeSessionsInputSchema.parse({
      target: { type: "captured", targets: uncertain.result.batch.unfinished },
    });
    const newer = await f.create();
    const retried = await f.sessionManagement.revokeSessions(retryInput, actor, audit);
    expect(retried).toMatchObject({
      changed: true,
      result: {
        sessions: { userSessionsTerminated: 1, clientSessionsTerminated: 1, unknown: 0 },
        batch: { unfinished: [] },
      },
    });
    const statuses = [await f.status(target.bearer), await f.status(newer.bearer), await f.status(current.bearer)];
    expect(statuses).toEqual(["terminated", "resolved", "resolved"]);
  });
});
