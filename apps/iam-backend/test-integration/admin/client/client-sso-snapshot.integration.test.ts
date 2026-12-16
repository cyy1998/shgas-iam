import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createClientAdmin, createClientRepository } from "@backend/directory/client/admin";
import { createApplicationAdmissionEvaluator } from "@backend/documents/core/user/admission";
import { UserDocumentFilterSchema } from "@backend/documents/core/user/query";
import { createCurrentUserDocumentProjectionBundle } from "@backend/documents/core/user/worker";
import {
  createClientCacheInvalidationRuntime,
  createClientSecretAuthenticator,
  createClientSnapshotRuntime,
  createGenericClientRuntime,
} from "@backend/identity/client-snapshot";
import { createSessionKernel } from "@backend/identity/session-kernel";
import type { SubjectAccessOperation } from "@backend/identity/subject-access";
import {
  createSubjectAccessOperations,
  createSubjectAccessReader,
  requireSubjectAccessOperation,
} from "@backend/identity/subject-access";
import { createSourceUnitOfWork, type DbTransaction } from "@backend/platform/db";
import { relations } from "@backend/platform/db/relations";
import { clients } from "@backend/platform/db/schema/public";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedClient, seedUser, testSsoPeppers } from "@backend/platform/db/testing/seed";
import { createErrorHandler } from "@backend/platform/http/middlewares/error-handler";
import { createUnitOfWork } from "@backend/platform/unit-of-work";
import { createCustomSsoAuthorization, createSsoRedirectUrlValidator } from "@backend/protocols/custom-sso/sso";
import type { AdminBindings } from "@backend/surfaces/admin/middlewares/admin-bindings";
import { createClientAdmissionAdapter } from "@backend/surfaces/admin/routes/admin/client-admission/client-admission.adapter";
import { createClientSsoAdapter } from "@backend/surfaces/admin/routes/admin/client-sso/client-sso.adapter";
import { addTestAdminAuthorizationMiddleware } from "@backend/surfaces/admin/testing/admin-authorization";
import {
  mountAdminRpc,
  readAdminResult,
  requestAdminMutation,
  requestAdminQuery,
} from "@backend/surfaces/admin/testing/admin-rpc";
import type { ClientSsoConfig } from "@iam/contracts-core";
import { ClientSsoProtocol, ClientStatus, OidcClientType, OidcScope, UserType } from "@iam/contracts-core";
import { useExclusiveRedisTestHarness } from "@iam/test-support/bun-redis";
import {
  type OwnedTestResourceLifecycle,
  runWithOwnedTestResources,
  waitForCondition,
} from "@iam/test-support/external-test-resources";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Hono } from "hono";

const getPg = useDrizzlePostgresTestHarness();
const getRedis = useExclusiveRedisTestHarness();

function openSnapshotRedis() {
  return getRedis().openScope("admin-api", ["redis", "observer"]);
}

async function withSnapshotRedis(
  run: (scope: Awaited<ReturnType<typeof openSnapshotRedis>>, resources: OwnedTestResourceLifecycle) => Promise<void>,
) {
  await runWithOwnedTestResources(async (resources) => {
    const scope = await openSnapshotRedis();
    resources.registerCleanup(scope.close);
    await run(scope, resources);
  });
}

function snapshotManagement(scope: Awaited<ReturnType<typeof openSnapshotRedis>>) {
  const { db } = getPg();
  const { redis } = scope.clients;
  const clientAdmin = createClientAdmin({
    clientSsoSecretPeppers: testSsoPeppers,
    clientRepository: createClientRepository(db),
    uow: createSourceUnitOfWork(db, logger),
    clientCache: createClientCacheInvalidationRuntime({ redis, logger }),
    admission: {
      evaluate: createApplicationAdmissionEvaluator(db).evaluate,
      validateFilter: (input) => UserDocumentFilterSchema.safeParse(input).data,
      adminClientCodes: [],
    },
  });
  return { clientAdmin, snapshots: createClientSnapshotRuntime({ db, redis, logger }) };
}

function readSnapshots(redis: Parameters<typeof createClientSnapshotRuntime>[0]["redis"]) {
  return createClientSnapshotRuntime({ db: getPg().db, redis });
}

function observeSnapshotQueries(redis: Parameters<typeof readSnapshots>[0]) {
  const queries: string[] = [];
  const db = drizzle({
    client: getPg().sql,
    relations,
    logger: { logQuery: (query) => queries.push(query) },
  });
  return { snapshots: createClientSnapshotRuntime({ db, redis }), queries };
}

const logger = { error() {}, warn() {} };
const oidc = {
  protocol: ClientSsoProtocol.Oidc,
  clientType: OidcClientType.Confidential,
  redirectUris: ["https://client.example/callback"],
  postLogoutRedirectUris: [],
  allowedScopes: [OidcScope.OpenId],
} as const;
async function seed(code: string) {
  return seedClient(getPg().db, {
    clientCode: code,
    clientName: "Snapshot candidate",
    clientSecret: `INTERNAL-SENTINEL-${code}`,
    ssoSecret: "SSO-SENTINEL",
  });
}

const custom = {
  protocol: ClientSsoProtocol.CustomSso,
  callbackEndpoints: ["https://app.example/sso/callback"],
  validRedirectUrls: ["https://app.example/work/*"],
  subjectClaims: ["subjectIdentifier"],
} satisfies ClientSsoConfig;

test("Custom SSO configuration persists, rejects invalid changes, preserves credentials, and invalidates its Snapshot", async () => {
  await withSnapshotRedis(async (scope) => {
    const code = scope.clientCode("custom");
    const { db } = getPg();
    await seed(code);
    const candidate = snapshotManagement(scope);
    const app = new Hono<AdminBindings>();
    addTestAdminAuthorizationMiddleware(app);
    app.onError(createErrorHandler({ ...logger, info() {} }));
    mountAdminRpc(app, { clientSso: createClientSsoAdapter(candidate.clientAdmin.sso).trpc });
    const save = (config: unknown) =>
      requestAdminMutation(app, "admin.clientSso.selectProtocol", { clientCode: code, data: { config } });
    const stored = () => db.select().from(clients).where(eq(clients.clientCode, code));

    await candidate.snapshots.client.acquire(code);
    const originalSecret = (await candidate.clientAdmin.sso.detail(code)).ssoSecretState.current;
    const response = await save(custom);
    expect(response.status).toBe(200);
    const body = await readAdminResult(response);
    expect(body).toMatchObject({
      ssoConfig: custom,
      issuedSecret: null,
      ssoSecretState: { current: originalSecret, previous: null },
    });
    expect(JSON.stringify(body)).not.toContain("SENTINEL");
    const detail = await requestAdminQuery(app, "admin.clientSso.detail", { clientCode: code });
    expect(await readAdminResult(detail)).toMatchObject({ ssoConfig: custom });
    const persisted = await stored();
    expect(persisted[0]?.ssoConfig).toEqual(custom);
    const published = await candidate.snapshots.client.acquire(code);
    expect(published).toMatchObject({ kind: "present", value: { ssoConfig: custom } });

    for (const invalid of [
      { ...custom, callbackEndpoint: "https://obsolete.example/cb" },
      { ...custom, callbackEndpoint: null },
      { ...custom, callbackType: "business" },
    ]) {
      const rejected = await save(invalid);
      expect(rejected.status).toBe(400);
      expect(await stored()).toEqual(persisted);
    }

    const updated = {
      ...custom,
      callbackEndpoints: ["https://business.example/sso/callback"],
    };
    for (const config of [updated, custom]) {
      const saved = await save(config);
      expect(saved.status).toBe(200);
    }
    expect((await candidate.clientAdmin.sso.detail(code)).ssoSecretState.current).toEqual(originalSecret);
    expect((await stored())[0]?.ssoConfig).toEqual(custom);

    const acquired = await readSnapshots(scope.clients.observer).client.acquire(code);
    expect(acquired).toMatchObject({ kind: "present", value: { ssoConfig: custom } });
    const audits = await db.query.auditLogs.findMany({ where: { targetCode: code } });
    expect(JSON.stringify(audits)).not.toContain("SENTINEL");
  });
});

test("rotation authentication reads both slots directly, retains accepted in-flight authentication", async () => {
  await withSnapshotRedis(async (scope) => {
    const code = scope.clientCode("secret");
    await seed(code);
    const sessions = createSessionKernel({
      db: getPg().db,
      readSessionTtls: async () => ({ userSessionTtlSeconds: 3600, clientSessionTtlSeconds: 1800 }),
      assertOperationActive() {},
    }).forOperation({});
    const root = await sessions.createUserSession({
      userId: (await seedUser(getPg().db)).id,
      accessVersion: 1,
      amr: ["pwd"],
    });
    const child = await sessions.openClientSession(root.observation, { clientId: code, protocol: "oidc" });
    if (!child.value) throw new Error("Expected ClientSession");
    const candidate = snapshotManagement(scope);
    const { snapshots: observer, queries } = observeSnapshotQueries(scope.clients.observer);
    const authentication = createClientSecretAuthenticator(observer.credentials, testSsoPeppers);
    const accepted = await authentication.authenticate(code, "SSO-SENTINEL");
    if (!accepted) throw new Error("Expected initial credential");
    const warm = await authentication.authenticate(code, "SSO-SENTINEL");
    expect(warm).toEqual(accepted);
    expect(queries).toHaveLength(2);
    expect(JSON.stringify(accepted)).not.toContain("SENTINEL");
    const wrong = await authentication.authenticate(code, "wrong");
    expect(wrong).toBeNull();
    const service = candidate.clientAdmin.sso;
    const target = { clientCode: code };
    const current = await service.rotateSecret(target);
    const old = await authentication.authenticate(code, "SSO-SENTINEL");
    expect(old).toMatchObject({ slot: "previous", credentialId: accepted.credentialId });
    const state = async () => (await service.detail(code)).ssoSecretState;
    await waitForCondition(async () => !!(await state()).previous?.lastUsedAt, {
      timeoutMs: 1000,
      description: "record previous credential usage",
    });
    const used = (await state()).previous?.lastUsedAt;
    const writes = () => queries.filter((query) => query.startsWith('update "client_sso_secret"'));
    expect(writes()).toHaveLength(1);
    await authentication.authenticate(code, "SSO-SENTINEL");
    expect((await state()).previous?.lastUsedAt).toBe(used);
    expect(writes()).toHaveLength(1);
    expect(await scope.clients.observer.keys("*client-cache:v1:credential:*")).toEqual([]);
    const newAccepted = await authentication.authenticate(code, current.secret);
    expect(newAccepted?.credentialId).toBe(current.credentialId);
    expect(accepted.credentialId).not.toBe(current.credentialId);
    // Authentication already accepted by the caller remains usable without another acquisition.
    expect(accepted).toMatchObject({ slot: "current", credentialId: old?.credentialId });
    const audits = await getPg().db.query.auditLogs.findMany();
    expect(JSON.stringify(audits)).not.toContain(current.secret);
    expect(await service.revokePreviousSecret(target)).toEqual({ revoked: true, credentialId: accepted.credentialId });
    let start = performance.now();
    expect(await authentication.authenticate(code, "SSO-SENTINEL")).toBeNull();
    expect(performance.now() - start).toBeLessThan(1000);
    expect(await service.revokePreviousSecret(target)).toEqual({ revoked: false, credentialId: null });
    const next = await service.rotateSecret(target);
    await getPg()
      .sql`update client_sso_secret set created_at=now()-interval '2 hours', expires_at=now()-interval '1 hour' where credential_id=${current.credentialId}`;
    expect((await state()).previous).toBeNull();
    expect(await authentication.authenticate(code, current.secret)).toBeNull();
    const last = await service.rotateSecret(target);
    expect(await service.revokeAllSecrets(target)).toEqual({ revokedCount: 2 });
    start = performance.now();
    expect(await authentication.authenticate(code, next.secret)).toBeNull();
    expect(await authentication.authenticate(code, last.secret)).toBeNull();
    expect(performance.now() - start).toBeLessThan(1000);
    expect(await state()).toEqual({ current: null, previous: null });
    const events = await getPg().db.query.auditLogs.findMany({ where: { targetCode: code } });
    expect(events.filter((event) => event.action === "admin.client.sso_secret_revoke_previous")).toMatchObject([
      { details: { credentialId: accepted.credentialId } },
    ]);
    expect(events.find((event) => event.action === "admin.client.sso_secret_revoke_all")?.details).toEqual({
      targetName: "Snapshot candidate",
      revokedCredentialIds: expect.arrayContaining([next.credentialId, last.credentialId]),
    });
    const rootAfter = await sessions.resolveUserSession(root.bearer);
    const childAfter = await sessions.resolveClientSessionForUse({
      clientId: code,
      userSessionId: root.observation.userSession.userSessionId,
      clientSessionId: child.value.clientSession.clientSessionId,
    });
    expect(rootAfter.status).toBe("resolved");
    expect(childAfter.status).toBe("resolved");
    if (rootAfter.status === "resolved") expect(rootAfter.value.userSession).toEqual(root.observation.userSession);
    if (childAfter.status === "resolved") expect(childAfter.value.clientSession).toEqual(child.value.clientSession);
  });
});

test("actual PG projection and candidate Admin mutation invalidate public observations", async () => {
  await withSnapshotRedis(async (scope) => {
    const code = scope.clientCode("sso");
    await seed(code);
    const candidate = snapshotManagement(scope);
    const cold = await candidate.snapshots.client.acquire(code);
    const warm = await candidate.snapshots.client.acquire(code);
    expect(cold).toEqual({
      kind: "present",
      value: {
        clientCode: code,
        clientName: "Snapshot candidate",
        status: ClientStatus.Enable,
        ssoConfig: null,
        ssoEnabled: false,
        admissionEnabled: false,
        admissionFilter: null,
      },
    });
    expect(warm).toEqual(cold);
    expect(JSON.stringify([cold, warm])).not.toContain("SENTINEL");
    const { snapshots: probe, queries } = observeSnapshotQueries(scope.clients.observer);
    await probe.client.acquire(code);
    expect(queries).toHaveLength(0);
    const genericCodeKey = `client-cache:v1:code:${code}`;
    const genericSecretKey = `client-cache:v1:secret:INTERNAL-SENTINEL-${code}`;
    await scope.clients.redis.mset(genericCodeKey, "stale", genericSecretKey, "stale");
    const noop = await candidate.clientAdmin.sso.save(code, {
      clientName: "Snapshot candidate",
    });
    expect(noop.changed).toBe(false);
    const genericCached = await scope.clients.redis.mget(genericCodeKey, genericSecretKey);
    expect(genericCached).toEqual([null, null]);
    await probe.client.acquire(code);
    expect(queries).toHaveLength(1);

    await candidate.clientAdmin.sso.selectProtocol(code, {
      ...oidc,
      redirectUris: [...oidc.redirectUris],
      postLogoutRedirectUris: [],
      allowedScopes: [...oidc.allowedScopes],
    });
    await candidate.clientAdmin.sso.setEnabled(code, true);
    const enabled = await candidate.snapshots.client.acquire(code);
    expect(enabled).toMatchObject({
      kind: "present",
      value: { ssoEnabled: true, ssoConfig: oidc },
    });
    await candidate.clientAdmin.sso.save(code, {
      status: ClientStatus.Maintenance,
      clientName: "Renamed application",
    });
    const maintenance = await candidate.snapshots.gate.acquire(code);
    expect(maintenance).toEqual({
      kind: "present",
      value: { clientCode: code, status: ClientStatus.Maintenance },
    });
    expect(cold).toMatchObject({
      kind: "present",
      value: { status: ClientStatus.Enable, clientName: "Snapshot candidate" },
    });
    const renamed = await probe.client.acquire(code);
    expect(renamed).toMatchObject({ kind: "present", value: { clientName: "Renamed application" } });
    const detail = await candidate.clientAdmin.sso.detail(code);
    expect(JSON.stringify(detail)).not.toContain("SENTINEL");
  });
});

test("Client writes clear both Redis caches without selecting from PostgreSQL after COMMIT", async () => {
  await withSnapshotRedis(async (scope) => {
    const code = scope.clientCode("dual-invalidation");
    const client = await seed(code);
    const { redis, observer } = scope.clients;
    const keys = [
      `client-cache:v1:client:${code}`,
      `client-cache:v1:code:${code}`,
      `client-cache:v1:secret:${client.clientSecret}`,
    ];
    const queries: string[] = [];
    const db = drizzle({
      client: getPg().sql,
      relations,
      logger: { logQuery: (query) => queries.push(query) },
    });
    const uow = createUnitOfWork({
      db: {
        async transaction<T>(work: (tx: DbTransaction) => Promise<T>) {
          const result = await db.transaction(work);
          queries.push("COMMIT");
          return result;
        },
      },
      logger,
      createTxPorts: (tx, { observability }) => ({ db: tx, observability }),
    });
    let cachedDuringTermination: Array<string | null> | undefined;
    const admin = createClientAdmin({
      clientSsoSecretPeppers: testSsoPeppers,
      clientRepository: createClientRepository(db),
      clientCache: createClientCacheInvalidationRuntime({ redis, logger }),
      uow,
      async revokeClientSessionsByClientCode() {
        cachedDuringTermination = await observer.mget(...keys);
      },
      admission: {
        evaluate: createApplicationAdmissionEvaluator(db).evaluate,
        validateFilter: (input) => UserDocumentFilterSchema.safeParse(input).data,
        adminClientCodes: [],
      },
    });
    const snapshots = readSnapshots(observer);
    const generic = createGenericClientRuntime({ db: getPg().db, redis: observer });
    const writes = {
      save: () => admin.sso.save(code, { clientName: "Renamed application" }),
      selectProtocol: () => admin.sso.selectProtocol(code, custom),
      setEnabled: () => admin.sso.setEnabled(code, true),
      rotateSecret: () => admin.sso.rotateSecret({ clientCode: code }),
      saveAdmission: () => admin.admission.save(code, { field: "username", op: "eq", value: "allowed" }),
      setAdmissionEnabled: () => admin.admission.setEnabled(code, true),
      deleteClient: () => admin.deleteClient(code),
    };
    for (const [operation, mutate] of Object.entries(writes)) {
      await snapshots.client.acquire(code);
      await generic.getClientByCode(code);
      expect(await observer.mget(...keys), operation).toEqual(keys.map(() => expect.any(String)));

      queries.length = 0;
      expect(await mutate(), operation).toMatchObject(
        operation === "rotateSecret" ? { secret: expect.any(String) } : { changed: true },
      );

      const commitIndex = queries.indexOf("COMMIT");
      expect(commitIndex, operation).toBeGreaterThan(0);
      const lock = queries.find((query) => /^select\b.*\bfor update$/i.test(query));
      expect(lock, operation).toBeDefined();
      expect(lock, operation).not.toMatch(/"(sso_secret|digest|pepper_version)"/i);
      expect(
        queries.slice(commitIndex + 1).filter((query) => /^\s*select\b/i.test(query)),
        operation,
      ).toEqual([]);
      expect(await observer.mget(...keys), operation).toEqual([null, null, null]);
    }
    expect(cachedDuringTermination?.every((value) => value !== null)).toBe(true);
  });
});

test("Admin save returns 200 and records its PostgreSQL audit when Redis invalidation fails", async () => {
  await withSnapshotRedis(async (scope) => {
    const code = scope.clientCode("failure");
    await seed(code);
    const observer = readSnapshots(scope.clients.observer);
    expect(await observer.client.acquire(code)).toMatchObject({
      kind: "present",
      value: { status: ClientStatus.Enable },
    });
    const redis = scope.clients.redis;
    const candidate = snapshotManagement(scope);
    const app = new Hono<AdminBindings>();
    addTestAdminAuthorizationMiddleware(app);
    app.onError(createErrorHandler({ ...logger, info() {} }));
    mountAdminRpc(app, { clientSso: createClientSsoAdapter(candidate.clientAdmin.sso).trpc });
    redis.disconnect();

    const response = await requestAdminMutation(app, "admin.clientSso.save", {
      clientCode: code,
      data: { status: ClientStatus.Maintenance },
    });
    expect(response.status).toBe(200);
    expect(await readAdminResult(response)).toMatchObject({
      changed: true,
      result: { status: ClientStatus.Maintenance },
    });
    expect(await getPg().db.query.clients.findFirst({ where: { clientCode: code } })).toMatchObject({
      status: ClientStatus.Maintenance,
    });
    expect(await getPg().db.query.auditLogs.findMany({ where: { targetCode: code } })).toMatchObject([
      { action: "admin.client.update", details: { status: ClientStatus.Maintenance } },
    ]);

    expect(await observer.client.acquire(code)).toMatchObject({
      kind: "present",
      value: { status: ClientStatus.Enable },
    });
    expect(await candidate.snapshots.client.acquire(code)).toMatchObject({
      kind: "present",
      value: { status: ClientStatus.Maintenance },
    });
  });
});

test("Custom SSO uses the observed admission policy through an in-flight policy change", async () => {
  await withSnapshotRedis(async (scope, lifecycle) => {
    const code = scope.clientCode("admission");
    await seed(code);
    await getPg().db.update(clients).set({ ssoConfig: custom, ssoEnabled: true }).where(eq(clients.clientCode, code));
    const subjectIdentifier = randomUUID();
    const user = await seedUser(getPg().db, {
      subjectIdentifier,
      username: `snapshot-${subjectIdentifier}`,
      name: "Snapshot admission",
      userType: UserType.External,
    });
    const clock = { nowDate: () => new Date() };
    const projection = createCurrentUserDocumentProjectionBundle();
    const document = await projection
      .createBuilder({ db: getPg().db, clock, batchSize: 100 })
      .buildOne({ userId: user.id, sourceVersion: "1" });
    if (!document || !(await projection.createRowRepository(getPg().db).upsert(document))) {
      throw new Error("Missing published admission document");
    }

    const operations = createSubjectAccessOperations({
      store: createSubjectAccessReader(getPg().db),
    });
    const kernel = createSessionKernel<SubjectAccessOperation>({
      db: getPg().db,
      readSessionTtls: async () => ({ userSessionTtlSeconds: 3600, clientSessionTtlSeconds: 1800 }),
      assertOperationActive: requireSubjectAccessOperation,
    });
    const root = await operations.run(async (operation) => {
      const account = await operation.acquireForLogin(subjectIdentifier);
      return kernel.forOperation(operation).createUserSession({
        ...account,
        amr: ["pwd"],
      });
    });

    const observer = readSnapshots(scope.clients.observer);
    const reached = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let pauseNext = false;
    const evaluator = createApplicationAdmissionEvaluator(getPg().db);
    const authorization = createCustomSsoAuthorization({
      kernel,
      db: getPg().db,
      clients: observer.client,
      codeTtlSeconds: 60,
      continuationTtlSeconds: 60,
      redirectUrls: createSsoRedirectUrlValidator({ logger }),
      admission: {
        async evaluate(input) {
          if (pauseNext) {
            pauseNext = false;
            reached.resolve();
            await resume.promise;
          }
          return evaluator.evaluate(input);
        },
      },
    });
    const authorize = (state: string) =>
      operations.run((operation) =>
        authorization.forOperation(operation).authorize({
          clientCode: code,
          redirectUrl: "https://app.example/work/admission",
          globalSessionToken: root.bearer,
          state,
        }),
      );
    const { admission } = snapshotManagement(scope).clientAdmin;
    const admin = new Hono<AdminBindings>();
    addTestAdminAuthorizationMiddleware(admin);
    admin.onError(createErrorHandler({ ...logger, info() {} }));
    mountAdminRpc(admin, { clientAdmission: createClientAdmissionAdapter(admission).trpc });
    const write = (procedure: "save" | "setEnabled", data: object) =>
      requestAdminMutation(admin, `admin.clientAdmission.${procedure}`, { clientCode: code, data });

    const initial = await observer.client.acquire(code);
    expect(initial).toMatchObject({ kind: "present", value: { admissionEnabled: false, admissionFilter: null } });
    expect(await authorize("disabled")).toMatchObject({ kind: "granted", code: expect.any(String), state: "disabled" });
    const filter = { field: "username", op: "eq", value: "admission-sentinel" } as const;
    expect((await write("save", { filter })).status).toBe(200);
    const saved = await observer.client.acquire(code);
    expect(saved).toMatchObject({ kind: "present", value: { admissionEnabled: false, admissionFilter: filter } });
    expect((await write("setEnabled", { enabled: true })).status).toBe(200);
    const enabled = await observer.client.acquire(code);
    expect(enabled).toMatchObject({ kind: "present", value: { admissionEnabled: true, admissionFilter: filter } });
    expect(saved).toMatchObject({ kind: "present", value: { admissionEnabled: false, admissionFilter: filter } });
    const denied = { kind: "denied", clientCode: code } as const;
    expect(await authorize("enabled")).toEqual(denied);

    pauseNext = true;
    const inFlight = authorize("in-flight");
    const settled = Promise.allSettled([inFlight]);
    lifecycle.registerCleanup(
      getRedis().registerStopExecutor(async () => {
        resume.resolve();
        await settled;
      }),
    );
    await Promise.race([
      reached.promise,
      inFlight.then(() => {
        throw new Error("Expected admission evaluation to pause");
      }),
    ]);

    expect((await write("setEnabled", { enabled: false })).status).toBe(200);
    const detail = await requestAdminQuery(admin, "admin.clientAdmission.detail", { clientCode: code });
    expect(detail.status).toBe(200);
    expect(await readAdminResult(detail)).toMatchObject({ enabled: false, filter });
    const updated = await observer.client.acquire(code);
    expect(updated).toMatchObject({ kind: "present", value: { admissionEnabled: false, admissionFilter: filter } });
    expect(await authorize("updated")).toMatchObject({ kind: "granted", code: expect.any(String), state: "updated" });
    resume.resolve();
    expect(await inFlight).toEqual(denied);
    const audits = await getPg().db.query.auditLogs.findMany({ where: { targetCode: code }, orderBy: { id: "asc" } });
    expect(audits.map(({ action, details }) => ({ action, details }))).toEqual([
      {
        action: "admin.client.admission.save",
        details: { changed: true, enabled: false, targetName: "Snapshot candidate" },
      },
      {
        action: "admin.client.admission.enabled",
        details: { changed: true, enabled: true, targetName: "Snapshot candidate" },
      },
      {
        action: "admin.client.admission.enabled",
        details: { changed: true, enabled: false, targetName: "Snapshot candidate" },
      },
    ]);
  });
});
