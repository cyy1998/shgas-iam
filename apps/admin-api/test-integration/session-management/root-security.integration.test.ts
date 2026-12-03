import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import process from "node:process";
import { createAdminApiRepositories } from "@admin-api/composition/repositories";
import { createRootSecurityComposition } from "@admin-api/composition/root-security";
import { createClientSsoSnapshotManagement } from "@admin-api/composition/services/client-sso-snapshots";
import { createAdminApiUnitOfWork } from "@admin-api/composition/tx";
import { createAdminApiUseCases } from "@admin-api/composition/use-cases";
import { createSessionManagementRoute } from "@admin-api/routes/admin/session-management/session-management.index";
import {
  SessionManagementRevokeSessionsInputSchema,
  SessionManagementSessionListResultVoSchema,
} from "@admin-api/routes/admin/session-management/session-management.schema";
import { createUserRoute } from "@admin-api/routes/admin/user/user.index";
import { AdminMutationCommittedError } from "@admin-api/services/admin-mutation/admin-mutation";
import { createAuditRepository } from "@admin-api/services/audit/audit.repository";
import { createAdminAuditService } from "@admin-api/services/audit/audit.service";
import { createClientRepository } from "@admin-api/services/client/client.repository";
import { createClientService } from "@admin-api/services/client/client.service";
import { createClientSsoRepository } from "@admin-api/services/client-sso/client-sso.repository";
import { createClientSsoService } from "@admin-api/services/client-sso/client-sso.service";
import {
  AdminLoginStateAuditFailedAfterEffectError,
  AdminLoginStateUnavailableError,
} from "@admin-api/services/session-management/session-management.error";
import { AdminSessionRevokeResultSchema } from "@admin-api/services/session-management/session-management.schema";
import { createFakePasswordHasher, createFakeRandom } from "@admin-api/test/fakes";
import createApp from "@iam/api-core/core/create-app";
import { createRouter } from "@iam/api-core/core/create-router";
import type { TierMiddleware } from "@iam/api-core/core/define-config";
import { createErrorHandler } from "@iam/api-core/middlewares";
import { createTRPCContext } from "@iam/api-core/trpc";
import { createClientSnapshots } from "@iam/client-snapshot/composition";
import { createGenericClientCache, createGenericClientCacheInvalidation } from "@iam/client-snapshot/generic-cache";
import {
  ApiErrorCode,
  ClientDelegationStatus,
  ClientSsoProtocol,
  ClientStatus,
  EmploymentStatus,
  OidcClientType,
  OidcScope,
  OrganizationLevel,
  OrganizationType,
  RoleStatus,
  UserStatus,
  UserType,
} from "@iam/contracts";
import type { DbClient } from "@iam/db";
import { createClientSnapshotRepository } from "@iam/db/client-snapshot";
import {
  auditLogs,
  clientDelegations,
  clients,
  employments,
  organizationClosures,
  organizations,
  positions,
  roles,
  userDocumentRebuildStates,
  users,
} from "@iam/db/schema";
import { createSubjectAccessTransitionRepository } from "@iam/db/subject-access-transition";
import { createDrizzlePostgresTestHarness } from "@iam/db/testing";
import { GenericClientRuntimeDtoSchema, toGenericClientRuntimeDto } from "@iam/domain/client";
import { createLoginRestriction } from "@iam/login-restriction";
import { createRedisLoginRestrictionStore } from "@iam/login-restriction/redis";
import { SystemLogEvent } from "@iam/runtime/logger";
import { type CapturedSession, SessionStorageError, type UserSession } from "@iam/session-kernel";
import { createSessionRedisTestScope } from "@iam/session-kernel/testing";
import type { SubjectAccessOperation } from "@iam/subject-access";
import {
  createSubjectAccessBarrier,
  requireSubjectAccessOperation,
  SubjectAccessUnavailableError,
} from "@iam/subject-access";
import { createSubjectAccessLifecycle } from "@iam/subject-access/lifecycle";
import { createRedisSubjectAccessStore, createSubjectAccessBootstrap } from "@iam/subject-access/redis";
import { runWithOwnedTestResources } from "@iam/test-support/external-test-resources";
import { createUnitOfWork, mapUnitOfWork } from "@iam/unit-of-work";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import pino from "pino";
import { z } from "zod";
import appConfig from "../../app.config";
import { addTestAdminAuthorizationMiddleware } from "../../src/testing/admin-authorization";
import { createAdminApiRedisTestHarness } from "../support/redis-test-harness";

let pg: Awaited<ReturnType<typeof createDrizzlePostgresTestHarness>>;
let barrierHarness: ReturnType<typeof createAdminApiRedisTestHarness>;
beforeAll(async () => {
  pg = await createDrizzlePostgresTestHarness();
  try {
    barrierHarness = createAdminApiRedisTestHarness();
  } catch (error) {
    await runWithOwnedTestResources(async (lifecycle) => {
      lifecycle.registerCleanup(() => pg.close());
      throw error;
    });
  }
});
beforeEach(async () => {
  await pg?.reset();
});
afterEach(async () => {
  await barrierHarness?.reset();
});
afterAll(async () => {
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => pg?.close());
    lifecycle.registerCleanup(() => barrierHarness?.close());
  });
});

async function fixture(options: { capturedExecutionError?: SessionStorageError } = {}) {
  const { url, registerStopExecutor } = barrierHarness;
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
    const [user] = await pg.db
      .insert(users)
      .values({
        username: `root-${randomUUID()}`,
        name: "Root Security",
        userType: UserType.Formal,
        status: UserStatus.Enable,
        password: "old-hash",
      })
      .returning();
    if (!user) throw new Error("User fixture missing");
    const account = user;
    const repositories = createAdminApiRepositories(pg.db);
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
    const unitOfWork = createAdminApiUnitOfWork({
      db: pg.db,
      logger,
      clock: { nowDate: () => new Date() },
      organizationDocumentJobProducer: {
        async enqueueOutboxEntries() {
          return { enqueued: 0 };
        },
      },
      userDocumentJobProducer: { enqueueOutboxEntries: async () => ({ enqueued: 0, jobIds: [] }) },
    });
    let failAudit = false;
    let unavailable = false;
    const barrierScope = await barrierHarness.createScope();
    closeBarrier = () => barrierScope.close();
    const clock = { nowDate: () => new Date() };
    const random = { uuid: randomUUID };
    const keyPrefix = `${barrierScope.clientCode("subject-access")}:`;
    const bootstrap = createSubjectAccessBootstrap({ redis: barrierScope.redis, random, keyPrefix });
    const barrier = createSubjectAccessBarrier({
      clock,
      random,
      store: createRedisSubjectAccessStore({ redis: barrierScope.redis, keyPrefix }),
    });
    const subjectAccessLifecycle = createSubjectAccessLifecycle({
      barrier,
      random,
      logger,
      transitionIntent: createSubjectAccessTransitionRepository(pg.db),
    });
    const loginRestriction = createLoginRestriction({
      clock: { now: Date.now },
      random,
      store: createRedisLoginRestrictionStore({ redis: barrierScope.redis }),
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
    const useCases = createAdminApiUseCases({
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
      redis: barrierScope.redis,
      redisObserver: barrierScope.observer,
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

function createSessionManagementTestApp(f: Awaited<ReturnType<typeof fixture>>, omitPrincipalSession = false) {
  const authorizedRoutes = new Hono();
  addTestAdminAuthorizationMiddleware(authorizedRoutes);
  authorizedRoutes.route("/", createSessionManagementRoute(f.sessionManagementAdapter));

  const middlewares: TierMiddleware[] = [f.authentication.adminAuthenticationHandler];
  if (omitPrincipalSession) {
    middlewares.push(async (c, next) => {
      c.set("principalSessionId", undefined);
      await next();
    });
  }

  return createApp(appConfig, {
    env: { nodeEnv: "production" },
    logger: pino({ enabled: false }),
    routes: { "/routes/admin/session-management/index.ts": { default: createRouter().route("/", authorizedRoutes) } },
    middlewares: { "/routes/admin/_middleware.ts": { default: middlewares } },
  });
}

const revokeSessionsPath = "/admin/session-management/sessions/revoke";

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
  return await app.request(revokeSessionsPath, {
    method: "POST",
    headers: { Client: "iam-admin", Cookie: `global_session=${bearer}`, "Content-Type": "application/json" },
    body: JSON.stringify({ target: { type: "captured", targets: [target] } }),
  });
}

test("Admin restriction release audits the effective change and repeated intent while leaving the root active", async () => {
  const f = await fixture();
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => f.scope.close());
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

    const audit = {
      actorType: "admin" as const,
      actorUserId: userId,
      principalSessionId: current.root.userSessionId,
    };
    const released = await f.sessionManagement.releaseLoginRestriction({ userId }, { ...audit, requestId: "release" });
    expect(released).toEqual({ changed: true, result: { failureStateCleared: true } });
    const repeated = await f.sessionManagement.releaseLoginRestriction({ userId }, { ...audit, requestId: "repeat" });
    expect(repeated).toEqual({ changed: false, result: { failureStateCleared: true } });

    const inventoryAfterRelease = await f.sessionManagement.listLoginRestrictions(query);
    expect(inventoryAfterRelease).toMatchObject({ total: 0, result: [] });
    const status = await f.status(current.bearer);
    expect(status).toBe("resolved");
    const audits = await pg.db.select().from(auditLogs).where(eq(auditLogs.targetId, userId));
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
  const f = await fixture();
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => f.scope.close());
    const current = await f.create();
    const other = await f.create();
    const audit = {
      actorType: "admin" as const,
      actorUserId: f.account.id,
      principalSessionId: current.root.userSessionId,
    };
    const result = await f.sessionManagement.revokeSessions(
      { target: { type: "user", userId: f.account.id } },
      { actorUserId: f.account.id, principalSessionId: current.root.userSessionId },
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
    const [updated] = await pg.db.select().from(users).where(eq(users.id, f.account.id));
    expect(updated?.password).toBe("hash:New-Password-183");
    const audits = await pg.db.select().from(auditLogs).where(eq(auditLogs.targetId, f.account.id));
    expect(audits.map((row) => row.action)).toContain("admin.user.reset_password");
    expect(audits.filter((row) => row.action === "admin.session.revoke_user")).toHaveLength(2);
  });
});

test.each(["revoke", "password"])(
  "self %s preserves uncertain after-effect audit classification when no termination is confirmed",
  async (command) => {
    const f = await fixture();
    await runWithOwnedTestResources(async (lifecycle) => {
      lifecycle.registerCleanup(() => f.scope.close());
      const current = await f.create();
      const audit = {
        actorType: "admin" as const,
        actorUserId: f.account.id,
        principalSessionId: current.root.userSessionId,
      };
      f.scope.failNext("revoke", true);
      f.setFailAudit();
      let failure: unknown;
      try {
        if (command === "revoke") {
          await f.sessionManagement.revokeSessions(
            { target: { type: "user", userId: f.account.id } },
            { actorUserId: f.account.id, principalSessionId: current.root.userSessionId },
            audit,
          );
        } else {
          await f.user.resetPasswordByUsername(f.account.username, audit);
        }
      } catch (error) {
        failure = error;
      }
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
      const rootStatus = await f.status(current.bearer);
      expect(rootStatus).toBe("resolved");
      const child = await f.operations.run(
        async (operation) =>
          await f.kernel.forOperation(operation).resolveClientSessionForUse({
            userSessionId: current.root.userSessionId,
            clientSessionId: current.child.clientSessionId,
            clientId: current.child.clientId,
          }),
      );
      expect(child.status).toBe("terminated");
      const [account] = await pg.db.select().from(users).where(eq(users.id, f.account.id));
      expect(account?.password).toBe(command === "password" ? "hash:New-Password-183" : "old-hash");
    });
  },
);

test("formal password reset reports committed failure when session after-effect audit fails", async () => {
  const f = await fixture();
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => f.scope.close());
    const current = await f.create();
    const other = await f.create();
    f.setFailAudit();
    let failure: unknown;
    try {
      await f.user.resetPasswordByUsername(f.account.username, {
        actorType: "admin",
        actorUserId: f.account.id,
        principalSessionId: current.root.userSessionId,
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(AdminMutationCommittedError);
    const [updated] = await pg.db.select().from(users).where(eq(users.id, f.account.id));
    expect(updated?.password).toBe("hash:New-Password-183");
    const statuses = [await f.status(current.bearer), await f.status(other.bearer)];
    expect(statuses).toEqual(["resolved", "terminated"]);
  });
});

test("formal Admin authentication accepts candidate roots and preserves Cookie on unknown permission", async () => {
  const f = await fixture();
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => f.scope.close());
    const root = await f.create();
    const app = new Hono();
    app.onError(createErrorHandler(f.logger));
    app.use("/protected", f.authentication.adminAuthenticationHandler);
    app.get("/protected", (c) => c.json({ allowed: true }));
    const headers = { Client: "iam-admin", Cookie: `global_session=${root.bearer}` };
    const ok = await app.request("/protected", { headers });
    expect(ok.status).toBe(200);
    f.setUnavailable();
    const unknown = await app.request("/protected", { headers });
    expect(unknown.status).toBe(503);
    expect(unknown.headers.get("set-cookie")).toBeNull();
  });
});

test("formal Admin authentication does not clear global_session when only Authorization was sent", async () => {
  const f = await fixture();
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => f.scope.close());
    const rootWithoutProfile = await f.create(randomUUID());
    const app = createSessionManagementTestApp(f);

    const response = await app.request(revokeSessionsPath, {
      method: "POST",
      headers: { Client: "iam-admin", Authorization: rootWithoutProfile.bearer },
    });

    expect(response.status).toBe(401);
    expect(response.headers.getSetCookie()).toEqual([]);
  });
});

test("candidate formal REST serializes only unified counts after real root authentication and password commit", async () => {
  const f = await fixture();
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => f.scope.close());
    const root = await f.create();
    await f.create();
    const app = new Hono();
    app.onError(createErrorHandler(f.logger));
    app.use("*", f.authentication.adminAuthenticationHandler);
    addTestAdminAuthorizationMiddleware(app);
    app.route("/admin", createSessionManagementRoute(f.sessionManagementAdapter));
    app.route("/admin", createUserRoute(f.userAdapter));
    const headers = {
      Client: "iam-admin",
      Cookie: `global_session=${root.bearer}`,
      "Content-Type": "application/json",
    };
    const revoke = await app.request("/admin/session-management/sessions/revoke", {
      method: "POST",
      headers,
      body: JSON.stringify({ target: { type: "user", userId: f.account.id } }),
    });
    expect(revoke.status).toBe(200);
    const body = z.object({ data: AdminSessionRevokeResultSchema }).parse(await revoke.json());
    expect(body.data.result).toMatchObject({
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
    const reset = await app.request(`/admin/users/${f.account.username}/reset-password`, {
      method: "POST",
      headers,
    });
    expect(reset.status).toBe(200);
    const resetBody = await reset.json();
    expect(resetBody).toMatchObject({
      data: { changed: true, result: "New-Password-183", sessions: { excluded: 1 } },
    });
  });
});

test("self password reset without the current root rejects before changing PostgreSQL", async () => {
  const f = await fixture();
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => f.scope.close());
    let failure: unknown;
    try {
      await f.user.resetPasswordByUsername(f.account.username, {
        actorType: "admin",
        actorUserId: f.account.id,
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    const [account] = await pg.db.select().from(users).where(eq(users.id, f.account.id));
    expect(account?.password).toBe("old-hash");
    const audits = await pg.db.select().from(auditLogs).where(eq(auditLogs.targetId, f.account.id));
    expect(audits).toEqual([]);
  });
});

test.each(["rest", "trpc"])(
  "formal %s lists both neutral record types and retries only original uncertain instances",
  async (transport) => {
    const f = await fixture();
    await runWithOwnedTestResources(async (lifecycle) => {
      lifecycle.registerCleanup(() => f.scope.close());
      const current = await f.create();
      const [targetUser] = await pg.db
        .insert(users)
        .values({
          username: `target-${randomUUID()}`,
          name: "Disabled target",
          userType: UserType.Formal,
          status: UserStatus.Enable,
        })
        .returning();
      if (!targetUser) throw new Error("Target missing");
      const original = await f.create(targetUser.subjectIdentifier);
      await pg.db.update(users).set({ status: UserStatus.Disable }).where(eq(users.id, targetUser.id));
      const app = new Hono();
      app.onError(createErrorHandler(f.logger));
      app.use("*", f.authentication.adminAuthenticationHandler);
      addTestAdminAuthorizationMiddleware(app);
      app.route("/admin", createSessionManagementRoute(f.sessionManagementAdapter));
      app.all("/rpc/*", (c) =>
        fetchRequestHandler({
          endpoint: "/rpc",
          req: c.req.raw,
          router: f.sessionManagementAdapter.sessionManagementAdminRouter,
          createContext: () => createTRPCContext({ honoCtx: c }),
        }),
      );
      const headers = {
        Client: "iam-admin",
        Cookie: `global_session=${current.bearer}`,
        "Content-Type": "application/json",
      };
      async function list(kind: "userSession" | "clientSession") {
        const input = { conditions: { userId: targetUser!.id, kind }, pageNum: 1, pageSize: 1 };
        const response =
          transport === "rest"
            ? await app.request("/admin/session-management/sessions/search", {
                method: "POST",
                headers,
                body: JSON.stringify(input),
              })
            : await app.request(`/rpc/listSessions?input=${encodeURIComponent(JSON.stringify(input))}`, {
                headers,
              });
        expect(response.status).toBe(200);
        const payload = z
          .object({ data: z.unknown().optional(), result: z.object({ data: z.unknown() }).optional() })
          .parse(await response.json());
        return SessionManagementSessionListResultVoSchema.parse(
          transport === "rest" ? payload.data : payload.result?.data,
        );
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
      const untouched = await f.status(original.bearer);
      expect(untouched).toBe("resolved");
      async function revoke(target: unknown) {
        const response = await app.request(
          transport === "rest" ? "/admin/session-management/sessions/revoke" : "/rpc/revokeSessions",
          { method: "POST", headers, body: JSON.stringify({ target }) },
        );
        expect(response.status).toBe(200);
        const payload = z
          .object({ data: z.unknown().optional(), result: z.object({ data: z.unknown() }).optional() })
          .parse(await response.json());
        return AdminSessionRevokeResultSchema.parse(transport === "rest" ? payload.data : payload.result?.data);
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
      const laterState = await f.operations.run(
        async (operation) =>
          await f.kernel.forOperation(operation).resolveClientSessionForUse({
            userSessionId: later.userSessionId,
            clientSessionId: later.clientSessionId,
            clientId: "client",
          }),
      );
      expect(laterState.status).toBe("resolved");
      const auditRows = await pg.db.select().from(auditLogs).where(eq(auditLogs.action, "admin.session.revoke"));
      expect(auditRows.length).toBeGreaterThanOrEqual(2);
      expect(auditRows.some((row) => row.targetType === "session_batch" && row.targetCode === null)).toBe(true);
      const storedDetails = JSON.stringify(
        auditRows.filter((row) => row.targetType === "session_batch").map((row) => row.details),
      );
      expect(storedDetails).not.toContain(original.child.clientSessionId);
      expect(storedDetails).not.toContain(current.root.userSessionId);
    });
  },
);

test("neutral inventory fails on damaged records and a missing inventory never restores a terminated root", async () => {
  const f = await fixture();
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => f.scope.close());
    const current = await f.create();
    const other = await f.create();
    const actor = { actorUserId: f.account.id, principalSessionId: current.root.userSessionId };
    const page = await f.sessionManagement.listSessions({ pageNum: 1, pageSize: 1 }, actor);
    expect(page.total).toBe(2);
    expect(page.result).toHaveLength(1);
    const target = page.result[0]!.record!.identity;
    const restore = await f.scope.corruptRecord(target);
    let failed: unknown;
    try {
      await f.sessionManagement.listSessions({ pageNum: 1, pageSize: 1 }, actor);
    } catch (error) {
      failed = error;
    }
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
  const f = await fixture();
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => f.scope.close());
    const original = await f.create();
    const [other] = await pg.db
      .insert(users)
      .values({ username: `delegator-${randomUUID()}`, name: "Delegator" })
      .returning();
    const [client] = await pg.db
      .insert(clients)
      .values({
        clientCode: f.clientCode("delegation-blocker"),
        clientName: "Delegation blocker",
        clientSecret: "test",
        extAttributes: {},
      })
      .returning();
    const [organization] = await pg.db
      .insert(organizations)
      .values({
        orgCode: `delegation-${randomUUID()}`,
        orgName: "Delegation scope",
        path: "scope",
        level: OrganizationLevel.One,
        orgType: OrganizationType.Company,
      })
      .returning();
    const [delegation] = await pg.db
      .insert(clientDelegations)
      .values({
        delegatorUserId: other!.id,
        delegateeUserId: f.account.id,
        organizationScopeId: organization!.id,
        clientId: client!.id,
        status: ClientDelegationStatus.Pause,
        startTime: new Date("2099-01-01"),
        endTime: new Date("2100-01-01"),
      })
      .returning();
    const barrierBefore = await f.barrier.read(f.account.subjectIdentifier);
    let failure: unknown;
    try {
      await f.user.deleteUser(f.account.username);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: "USER.HAS_OPEN_CLIENT_DELEGATION", httpStatus: 409 });
    const barrierAfter = await f.barrier.read(f.account.subjectIdentifier);
    const accountAfter = await pg.db.select().from(users).where(eq(users.id, f.account.id));
    const delegationAfter = await pg.db
      .select()
      .from(clientDelegations)
      .where(eq(clientDelegations.id, delegation!.id));
    const audits = await pg.db.select().from(auditLogs).where(eq(auditLogs.targetId, f.account.id));
    const dirty = await pg.db
      .select()
      .from(userDocumentRebuildStates)
      .where(eq(userDocumentRebuildStates.userId, f.account.id));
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
    const f = await fixture();
    await runWithOwnedTestResources(async (lifecycle) => {
      lifecycle.registerCleanup(() => f.scope.close());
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
      const [committed] = await pg.db.select().from(users).where(eq(users.id, f.account.id));
      expect(command === "delete" ? committed?.isDelete : committed?.status === UserStatus.Disable).toBe(true);
      const rootStatus = await f.status(original.bearer);
      expect(rootStatus).toBe("terminated");
      const auditRows = await pg.db.select().from(auditLogs).where(eq(auditLogs.targetId, f.account.id));
      expect(auditRows.length).toBeGreaterThan(0);
      // Test-owned source restoration creates a fresh access generation; it is not a production restore workflow.
      await pg.db.update(users).set({ status: UserStatus.Enable, isDelete: false }).where(eq(users.id, f.account.id));
      const transition = await f.barrier.beginBlocking(f.account.subjectIdentifier);
      await f.barrier.prepareRepair(transition, "enabled");
      await f.barrier.finalize(transition, "enabled");
      const newer = await f.create();
      await prepared.revoke({});
      const newerStatus = await f.status(newer.bearer);
      expect(newerStatus).toBe("resolved");
    });
  },
);

test("real resignation no-op retries original residual sessions after an unconfirmed first effect", async () => {
  const f = await fixture();
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => f.scope.close());
    const original = await f.create();
    f.scope.failNext("revoke");
    await f.useCases.employment.resignUser.execute(
      { username: f.account.username },
      { auditContext: { actorType: "admin", actorUserId: f.account.id } },
    );
    const firstStatus = await f.status(original.bearer);
    expect(firstStatus).toBe("resolved");
    const retried = await f.useCases.employment.resignUser.execute(
      { username: f.account.username },
      { auditContext: { actorType: "admin", actorUserId: f.account.id } },
    );
    expect(retried.changed).toBe(false);
    const finalStatus = await f.status(original.bearer);
    expect(finalStatus).toBe("terminated");
  });
});

test("Role-blocked Client deletion preserves real sessions and cached Snapshot observations", async () => {
  const f = await fixture();
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => f.scope.close());
    const code = f.clientCode("role-blocked");
    const [client] = await pg.db
      .insert(clients)
      .values({
        clientCode: code,
        clientName: "Role blocked",
        clientSecret: "test-internal",
        extAttributes: {},
      })
      .returning();
    await pg.db.insert(roles).values({
      clientId: client!.id,
      roleCode: code,
      roleName: "Paused reader",
      status: RoleStatus.Pause,
    });
    const original = await f.create(f.account.subjectIdentifier, code);
    const { management, snapshots } = createClientSsoSnapshotManagement({
      clientCache: createGenericClientCacheInvalidation({ redis: f.redis }),
      db: pg.db,
      redis: f.redis,
      logger: f.logger,
      sessionTermination: f.lifecycleRevocation,
    });
    const warm = await snapshots.client.acquire(code);
    const credential = await snapshots.credential.acquire(code);
    const source = createClientSnapshotRepository(pg.db);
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
    let failure: unknown;
    try {
      await management.service.deleteClient(code);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: ApiErrorCode.ClientHasRole, httpStatus: 409 });
    const after = await pg.db.select().from(clients).where(eq(clients.clientCode, code));
    const audits = await pg.db.select().from(auditLogs).where(eq(auditLogs.targetCode, code));
    expect(after).toEqual([client!]);
    expect(audits).toEqual([]);
    const observed = await probe.client.acquire(code);
    const observedCredential = await probe.credential.acquire(code);
    expect(observed).toEqual(warm);
    expect(observedCredential).toEqual(credential);
    expect(reads).toEqual({ client: 0, credential: 0 });
    const session = await f.operations.run((operation) =>
      f.kernel.forOperation(operation).resolveClientSessionForUse({
        userSessionId: original.root.userSessionId,
        clientSessionId: original.child.clientSessionId,
        clientId: code,
      }),
    );
    expect(session.status).toBe("resolved");
  });
});

test.each(["confirmed", "unknown"] as const)(
  "Internal API Secret rotation with %s COMMIT clears both keys",
  async (commit) => {
    const f = await fixture();
    await runWithOwnedTestResources(async (lifecycle) => {
      lifecycle.registerCleanup(() => f.scope.close());
      const code = f.clientCode("internal-credential");
      await pg.db.insert(clients).values({
        clientCode: code,
        clientName: "Independent credentials",
        clientSecret: "original-internal-secret",
        extAttributes: {},
      });
      const clientCache = createGenericClientCacheInvalidation({ redis: f.redis });
      const { management, snapshots } = createClientSsoSnapshotManagement({
        clientCache,
        db: pg.db,
        redis: f.redis,
        logger: f.logger,
        sessionTermination: f.lifecycleRevocation,
      });
      await management.service.selectProtocol(code, {
        protocol: ClientSsoProtocol.Oidc,
        clientType: OidcClientType.Confidential,
        redirectUris: ["https://client.example/callback"],
        postLogoutRedirectUris: [],
        allowedScopes: [OidcScope.OpenId],
      });
      await management.service.setEnabled(code, true);
      const [before] = await pg.db.select().from(clients).where(eq(clients.clientCode, code));
      if (!before) throw new Error("Client fixture missing");
      const original = await f.create(f.account.subjectIdentifier, code);
      const credentialBefore = await snapshots.credential.acquire(code);
      expect(credentialBefore.kind).toBe("present");
      const genericCache = createGenericClientCache({
        redis: f.redisObserver,
        schema: GenericClientRuntimeDtoSchema,
        source: {
          async getClientByCode(clientCode) {
            const row = await createClientRepository(pg.db).getAnyClientByCode(clientCode);
            return row ? toGenericClientRuntimeDto(row) : null;
          },
          async getClientBySecret(secret) {
            const [row] = await pg.db.select().from(clients).where(eq(clients.clientSecret, secret));
            return row ? toGenericClientRuntimeDto(row) : null;
          },
        },
      });
      const beforeRotation = await genericCache.getClientByCode(code);
      expect(beforeRotation).toMatchObject({ clientSecret: "original-internal-secret" });
      await f.redis.set("cache:client:secret:rotated-internal-secret", "stale-new-alias");
      const commitFailure = new Error("COMMIT acknowledgement lost");
      const service = createClientService({
        clientRepository: createClientRepository(pg.db),
        clientCache,
        clientRuntimeInvalidation: snapshots,
        clientMutationLogger: f.logger,
        management: management.service,
        uow: createUnitOfWork({
          db:
            commit === "confirmed"
              ? pg.db
              : {
                  async transaction<T>(work: (tx: DbClient) => Promise<T>): Promise<T> {
                    await pg.db.transaction(work);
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
      const after = await pg.db.select().from(clients).where(eq(clients.clientCode, code));
      expect(after).toEqual([{ ...before, clientSecret: "rotated-internal-secret", updateTime: expect.any(Date) }]);
      const credentialAfter = await snapshots.credential.acquire(code);
      expect(credentialAfter).toEqual(credentialBefore);
      const rootAfter = await f.operations.run((operation) =>
        f.kernel.forOperation(operation).resolveUserSession(original.bearer),
      );
      const childAfter = await f.operations.run((operation) =>
        f.kernel.forOperation(operation).resolveClientSessionForUse({
          userSessionId: original.root.userSessionId,
          clientSessionId: original.child.clientSessionId,
          clientId: code,
        }),
      );
      expect(rootAfter).toMatchObject({ status: "resolved", value: { userSession: original.root } });
      expect(childAfter).toMatchObject({ status: "resolved", value: { clientSession: original.child } });
    });
  },
);

test.each(["disable", "delete"] as const)(
  "a committed Client %s invalidates both generic Redis keys",
  async (operation) => {
    const f = await fixture();
    await runWithOwnedTestResources(async (lifecycle) => {
      lifecycle.registerCleanup(() => f.scope.close());
      const code = f.clientCode(operation);
      const secret = `internal-${code}`;
      await pg.db
        .insert(clients)
        .values({ clientCode: code, clientName: code, clientSecret: secret, extAttributes: {} });
      const keys = [`cache:client:code:${code}`, `cache:client:secret:${secret}`] as const;
      await f.redis.mset(keys[0], "old-code", keys[1], "old-secret");
      const { management } = createClientSsoSnapshotManagement({
        clientCache: createGenericClientCacheInvalidation({ redis: f.redis }),
        db: pg.db,
        redis: f.redis,
        logger: f.logger,
        sessionTermination: f.lifecycleRevocation,
      });

      const result = await (operation === "disable"
        ? management.service.save(code, { status: ClientStatus.Disable })
        : management.service.deleteClient(code));
      const values = await f.redisObserver.mget(...keys);
      const [current] = await pg.db.select().from(clients).where(eq(clients.clientCode, code));

      expect(result.changed).toBe(true);
      expect(values).toEqual([null, null]);
      expect(current).toMatchObject(operation === "disable" ? { status: ClientStatus.Disable } : { isDelete: true });
    });
  },
);

test.each(["pause", "resume", "end", "setPrimary", "clearPrimary", "transfer"] as const)(
  "Employment %s preserves existing UserSession and ClientSession instances and deadlines",
  async (command) => {
    const f = await fixture();
    await runWithOwnedTestResources(async (lifecycle) => {
      lifecycle.registerCleanup(() => f.scope.close());
      const [organization] = await pg.db
        .insert(organizations)
        .values({
          orgCode: f.clientCode("employment-org"),
          orgName: "Employment organization",
          path: "/employment",
          level: OrganizationLevel.One,
          orgType: OrganizationType.Department,
        })
        .returning();
      const [position, destination] = await pg.db
        .insert(positions)
        .values([
          { posCode: f.clientCode("employment-pos"), posName: "Original position" },
          { posCode: f.clientCode("employment-dest"), posName: "Destination position" },
        ])
        .returning();
      if (!organization || !position || !destination) throw new Error("Employment parents missing");
      await pg.db
        .insert(organizationClosures)
        .values({ ancestorId: organization.id, descendantId: organization.id, depth: 0 });
      const [employment] = await pg.db
        .insert(employments)
        .values({
          userId: f.account.id,
          orgId: organization.id,
          posId: position.id,
          startTime: null,
          status: command === "resume" ? EmploymentStatus.Pause : EmploymentStatus.Enable,
          isPrimary: command === "clearPrimary",
        })
        .returning();
      if (!employment) throw new Error("Employment fixture missing");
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
      const persisted = await pg.db.select().from(employments).where(eq(employments.userId, f.account.id));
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
  const f = await fixture();
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => f.scope.close());
    const code = f.clientCode("lifecycle");
    await pg.db.insert(clients).values({
      clientCode: code,
      clientName: "Lifecycle",
      clientSecret: "test-internal",
      status: ClientStatus.Enable,
      extAttributes: {},
    });
    const original = await f.create(f.account.subjectIdentifier, code);
    const other = await f.create();
    const { management } = createClientSsoSnapshotManagement({
      clientCache: createGenericClientCacheInvalidation({ redis: f.redis }),
      db: pg.db,
      redis: f.redis,
      logger: f.logger,

      sessionTermination: f.lifecycleRevocation,
    });
    for (const patch of [
      { clientName: "Edited" },
      { status: ClientStatus.Maintenance },
      { status: ClientStatus.Disable },
      { status: ClientStatus.Enable },
    ]) {
      await management.service.save(code, patch);
      const before = await f.operations.run(
        async (operation) =>
          await f.kernel.forOperation(operation).resolveClientSessionForUse({
            userSessionId: original.root.userSessionId,
            clientSessionId: original.child.clientSessionId,
            clientId: code,
          }),
      );
      expect(before.status).toBe("resolved");
    }
    const app = new Hono();
    app.onError(createErrorHandler(f.logger));
    app.use("*", f.authentication.adminAuthenticationHandler);
    addTestAdminAuthorizationMiddleware(app);
    app.route("/admin", management.rest);
    const headers = { Client: "iam-admin", Cookie: `global_session=${other.bearer}` };
    f.scope.failNext("revoke");
    const unknown = await app.request(`/admin/clients-sso/${code}`, { method: "DELETE", headers });
    expect(unknown.status).toBe(500);
    const [deleted] = await pg.db.select().from(clients).where(eq(clients.clientCode, code));
    expect(deleted?.isDelete).toBe(true);
    const retry = await app.request(`/admin/clients-sso/${code}`, { method: "DELETE", headers });
    expect(retry.status).toBe(200);
    const retryBody = await retry.json();
    expect(retryBody).toMatchObject({ data: { changed: false, result: null } });
    const after = await f.operations.run(
      async (operation) =>
        await f.kernel.forOperation(operation).resolveClientSessionForUse({
          userSessionId: original.root.userSessionId,
          clientSessionId: original.child.clientSessionId,
          clientId: code,
        }),
    );
    const otherAfter = await f.operations.run(
      async (operation) =>
        await f.kernel.forOperation(operation).resolveClientSessionForUse({
          userSessionId: other.root.userSessionId,
          clientSessionId: other.child.clientSessionId,
          clientId: "client",
        }),
    );
    expect(after.status).toBe("terminated");
    expect(otherAfter.status).toBe("resolved");
    const rootAfter = await f.status(original.bearer);
    expect(rootAfter).toBe("resolved");
  });
});

test("candidate REST and tRPC keep HR outside session management without changing real records", async () => {
  const f = await fixture();
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => f.scope.close());
    const root = await f.create();
    const app = new Hono();
    app.onError(createErrorHandler(f.logger));
    app.use("*", f.authentication.adminAuthenticationHandler);
    addTestAdminAuthorizationMiddleware(app, ["iam:hr-admin"]);
    app.route("/admin", createSessionManagementRoute(f.sessionManagementAdapter));
    app.all("/rpc/*", (c) =>
      fetchRequestHandler({
        endpoint: "/rpc",
        req: c.req.raw,
        router: f.sessionManagementAdapter.sessionManagementAdminRouter,
        createContext: () => createTRPCContext({ honoCtx: c }),
      }),
    );
    const headers = {
      Client: "iam-admin",
      Cookie: `global_session=${root.bearer}`,
      "Content-Type": "application/json",
    };
    for (const path of ["/admin/session-management/sessions/revoke", "/rpc/revokeSessions"]) {
      const response = await app.request(path, {
        method: "POST",
        headers,
        body: JSON.stringify({ target: { type: "user", userId: f.account.id } }),
      });
      expect(response.status).toBe(403);
    }
    const status = await f.operations.run(
      async (operation) =>
        await f.kernel.forOperation(operation).resolveClientSessionForUse({
          userSessionId: root.root.userSessionId,
          clientSessionId: root.child.clientSessionId,
          clientId: "client",
        }),
    );
    expect(status.status).toBe("resolved");
    const rows = await pg.db.select().from(auditLogs).where(eq(auditLogs.targetId, f.account.id));
    expect(rows).toEqual([]);
  });
});

test("captured revocation without a current principal session returns 409 and persists failure audit", async () => {
  const f = await fixture();
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => f.scope.close());
    const current = await f.create();
    const original = await f.create();
    const app = createSessionManagementTestApp(f, true);

    const response = await requestCapturedRevoke(app, current.bearer, capturedRoot(original.root));
    const body = await response.json();
    const rows = await pg.db.select().from(auditLogs).where(eq(auditLogs.action, "admin.session.revoke"));
    const targetStatus = await f.status(original.bearer);

    expect(response.status).toBe(409);
    expect(body).toMatchObject({ code: ApiErrorCode.AdminSessionCurrentProtected });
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
  const f = await fixture({ capturedExecutionError: new SessionStorageError("failed") });
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => f.scope.close());
    const current = await f.create();
    const original = await f.create();
    const app = createSessionManagementTestApp(f);

    const response = await requestCapturedRevoke(app, current.bearer, capturedRoot(original.root));
    const body = await response.json();
    const rows = await pg.db.select().from(auditLogs).where(eq(auditLogs.action, "admin.session.revoke"));
    const targetStatus = await f.status(original.bearer);

    expect(response.status).toBe(503);
    expect(body).toMatchObject({ code: ApiErrorCode.AdminLoginStateUnavailable });
    expect(rows).toEqual([]);
    expect(targetStatus).toBe("resolved");
  });
});

test.each([
  { status: "unknown", code: ApiErrorCode.AdminLoginStateAuditFailedAfterEffect, targetStatus: "terminated" },
  { status: "failed", code: ApiErrorCode.InternalError, targetStatus: "resolved" },
] as const)(
  "captured revocation classifies audit failure after a $status result",
  async ({ status, code, targetStatus }) => {
    const f = await fixture();
    await runWithOwnedTestResources(async (lifecycle) => {
      lifecycle.registerCleanup(() => f.scope.close());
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
      const body = await response.json();
      const actualTargetStatus = await f.status(original.bearer);
      const logs = f.errorLogs.filter((log) => log.event === SystemLogEvent.AdminLoginStateAuditFailedAfterEffect);

      expect(response.status).toBe(500);
      expect(body).toMatchObject({ code });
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
  const f = await fixture();
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => f.scope.close());
    const current = await f.create();
    const missing = await f.create();
    const replaced = await f.create();
    const broken = await f.create();
    const actor = { actorUserId: f.account.id, principalSessionId: current.root.userSessionId };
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
    const rootStatus = await f.status(current.bearer);
    expect(rootStatus).toBe("resolved");
  });
});

test("Client deletion audit rollback and unknown COMMIT preserve their true PostgreSQL and Redis outcomes", async () => {
  const f = await fixture();
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => f.scope.close());
    const code = f.clientCode("commit");
    await pg.db.insert(clients).values({
      clientCode: code,
      clientName: "Commit",
      clientSecret: "test-internal",
      status: ClientStatus.Enable,
      extAttributes: {},
    });
    const original = await f.create(f.account.subjectIdentifier, code);
    const { snapshots } = createClientSsoSnapshotManagement({
      clientCache: createGenericClientCacheInvalidation({ redis: f.redis }),
      db: pg.db,
      redis: f.redis,
      logger: f.logger,

      sessionTermination: f.lifecycleRevocation,
    });
    const warm = await snapshots.client.acquire(code);
    expect(warm.kind).toBe("present");
    const auditFailure = new Error("Injected audit rejection");
    const auditRejected = createClientSsoService({
      client: createClientSsoRepository(pg.db),
      uow: createUnitOfWork({
        db: pg.db,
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
    let failed: unknown;
    try {
      await auditRejected.deleteClient(code);
    } catch (error) {
      failed = error;
    }
    expect(failed).toBe(auditFailure);
    const [rolledBack] = await pg.db.select().from(clients).where(eq(clients.clientCode, code));
    expect(rolledBack?.isDelete).toBe(false);
    const rollbackState = await f.operations.run(
      async (operation) =>
        await f.kernel.forOperation(operation).resolveClientSessionForUse({
          userSessionId: original.root.userSessionId,
          clientSessionId: original.child.clientSessionId,
          clientId: code,
        }),
    );
    expect(rollbackState.status).toBe("resolved");
    const unknownCommit = new Error("Injected response loss after real PostgreSQL commit");
    const uncertainDb = new Proxy(pg.db, {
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
    const uncertain = createClientSsoSnapshotManagement({
      clientCache: createGenericClientCacheInvalidation({ redis: f.redis }),
      db: uncertainDb,
      redis: f.redis,
      logger: f.logger,

      sessionTermination: f.lifecycleRevocation,
    });
    let outcome: unknown;
    try {
      await uncertain.management.service.deleteClient(code);
    } catch (error) {
      outcome = error;
    }
    expect(outcome).toBe(unknownCommit);
    expect(outcome).not.toBeInstanceOf(AdminMutationCommittedError);
    const [committed] = await pg.db.select().from(clients).where(eq(clients.clientCode, code));
    expect(committed?.isDelete).toBe(true);
    const invalidated = await snapshots.client.acquire(code);
    expect(invalidated.kind).toBe("absent");
    const state = await f.operations.run(
      async (operation) =>
        await f.kernel.forOperation(operation).resolveClientSessionForUse({
          userSessionId: original.root.userSessionId,
          clientSessionId: original.child.clientSessionId,
          clientId: code,
        }),
    );
    expect(state.status).toBe("resolved");
  });
});

test("single-root and captured revocation reject 10001 distinct sessions before effects", async () => {
  const f = await fixture();
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => f.scope.close());
    const current = await f.create();
    const target = await f.create();
    const actor = { actorUserId: f.account.id, principalSessionId: current.root.userSessionId };
    const audit = { actorType: "admin" as const, actorUserId: f.account.id };
    const children = await f.scope.seedClientSessions(
      target.root,
      Array.from({ length: 9999 }, (_, index) => `budget-${index}`),
    );
    const root = {
      kind: "userSession" as const,
      id: target.root.userSessionId,
      instance: target.root.instance,
      userSessionId: target.root.userSessionId,
      subjectIdentifier: target.root.subjectIdentifier,
    };
    const targets: CapturedSession[] = [
      root,
      {
        kind: "clientSession",
        id: target.child.clientSessionId,
        instance: target.child.instance,
        userSessionId: root.id,
        subjectIdentifier: root.subjectIdentifier,
        clientId: target.child.clientId,
      },
      ...children,
    ];
    const [singleRoot, captured] = await Promise.allSettled([
      f.sessionManagement.revokeSessions({ target: { type: "session", principalSessionId: root.id } }, actor, audit),
      f.revocation.executeCapturedSessions(targets),
    ]);
    if (singleRoot.status !== "rejected" || captured.status !== "rejected")
      throw new Error("Both revocation paths must reject a batch over budget");
    expect(singleRoot.reason).toBeInstanceOf(AdminLoginStateUnavailableError);
    expect(singleRoot.reason.cause).toHaveProperty("message", "Session capture exceeds the request budget");
    expect(captured.reason).toHaveProperty("message", "Session capture exceeds the request budget");
    const rootStatus = await f.status(target.bearer);
    const inventory = await f.operations.run(async (operation) =>
      f.kernel
        .forOperation(operation)
        .listSessions({ kind: "clientSession", userSessionId: root.id, offset: 0, limit: 1 }),
    );
    expect(rootStatus).toBe("resolved");
    expect(inventory.total).toBe(10000);
  });
});

test("the executor accepts 10000 distinct captured identities and deduplicates before enforcing its budget", async () => {
  const f = await fixture();
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => f.scope.close());
    const target = await f.create();
    const captured = await f.scope.seedClientSessions(
      target.root,
      Array.from({ length: 10000 }, (_, index) => `execution-limit-${index}`),
    );
    // Simulate transport loss on the first 9999 attempts, then exercise the last
    // item against Redis to prove execution reached the end of the tenth batch.
    f.scope.failNext("revoke", false, 9999);
    const result = await f.revocation.executeCapturedSessions([...captured, captured[0]!]);
    expect(result.results.map(({ target }) => target)).toEqual(captured);
    expect(result.unfinished).toEqual(captured.slice(0, -1));
    expect(result.clientSessionsTerminated).toBe(1);
    expect(result.results.at(-1)).toMatchObject({ status: "terminated" });
  });
});

test("an unfinished batch retries distinct captured sessions without expanding to newer sessions", async () => {
  const f = await fixture();
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => f.scope.close());
    const current = await f.create();
    const target = await f.create();
    const actor = { actorUserId: f.account.id, principalSessionId: current.root.userSessionId };
    const audit = { actorType: "admin" as const, actorUserId: f.account.id };
    await f.scope.seedClientSessions(
      target.root,
      Array.from({ length: 999 }, (_, index) => `retry-client-${index}`),
    );
    f.scope.failNext("revoke", false, 1001);
    const uncertain = await f.sessionManagement.revokeSessions(
      { target: { type: "session", principalSessionId: target.root.userSessionId } },
      actor,
      audit,
    );
    if (!("sessions" in uncertain.result) || !uncertain.result.batch) throw new Error("Missing batch");
    expect(uncertain).toMatchObject({
      changed: false,
      result: { sessions: { userSessionsTerminated: 0, clientSessionsTerminated: 0, unknown: 1001 } },
    });
    expect(uncertain.result.batch.unfinished).toHaveLength(1001);
    const retryInput = SessionManagementRevokeSessionsInputSchema.parse({
      target: { type: "captured", targets: uncertain.result.batch.unfinished },
    });
    const newer = await f.create();
    const retried = await f.sessionManagement.revokeSessions(retryInput, actor, audit);
    expect(retried).toMatchObject({
      changed: true,
      result: {
        sessions: { userSessionsTerminated: 1, clientSessionsTerminated: 1000, unknown: 0 },
        batch: { unfinished: [] },
      },
    });
    const statuses = [await f.status(target.bearer), await f.status(newer.bearer), await f.status(current.bearer)];
    expect(statuses).toEqual(["terminated", "resolved", "resolved"]);
  });
});
