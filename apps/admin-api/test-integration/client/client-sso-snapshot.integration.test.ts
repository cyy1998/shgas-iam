import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createClientAdmissionManagement } from "@admin-api/composition/services/client-admission-management";
import { createClientSsoSnapshotManagement } from "@admin-api/composition/services/client-sso-snapshots";
import { createClientAdmissionAdapter } from "@admin-api/routes/admin/client-admission/client-admission.adapter";
import { createAuditRepository } from "@admin-api/services/audit/audit.repository";
import { createAdminAuditService } from "@admin-api/services/audit/audit.service";
import { createClientSsoRepository } from "@admin-api/services/client-sso/client-sso.repository";
import { createClientSsoService } from "@admin-api/services/client-sso/client-sso.service";
import { createErrorHandler } from "@iam/api-core/middlewares";
import { createClientSnapshots } from "@iam/client-snapshot/composition";
import { createClientSecretAuthenticator } from "@iam/client-snapshot/credentials";
import { createGenericClientCacheInvalidation } from "@iam/client-snapshot/generic-cache";
import { createClientSnapshotMaintenance } from "@iam/client-snapshot/maintenance";
import type { ClientSsoConfig } from "@iam/contracts";
import {
  ApiErrorCode,
  ClientSsoCallbackType,
  ClientSsoProtocol,
  ClientStatus,
  OidcClientType,
  OidcScope,
  UserType,
} from "@iam/contracts";
import { createCustomSsoAuthorization, createSsoRedirectUrlValidator } from "@iam/custom-sso";
import type { DbClient } from "@iam/db";
import { createClientSnapshotRepository } from "@iam/db/client-snapshot";
import { auditLogs, clients, users } from "@iam/db/schema";
import { useDrizzlePostgresTestHarness } from "@iam/db/testing";
import { createApplicationAdmissionEvaluator } from "@iam/documents/user/admission";
import { createCurrentUserDocumentProjectionBundle } from "@iam/documents/user/worker";
import { createSessionKernel } from "@iam/session-kernel";
import type { SubjectAccessOperation } from "@iam/subject-access";
import {
  createSubjectAccessBarrier,
  createSubjectAccessOperations,
  requireSubjectAccessOperation,
} from "@iam/subject-access";
import { createRedisSubjectAccessStore, createSubjectAccessBootstrap } from "@iam/subject-access/redis";
import { useExclusiveRedisTestHarness } from "@iam/test-support/bun-redis";
import { runWithOwnedTestResources } from "@iam/test-support/external-test-resources";
import { createUnitOfWork } from "@iam/unit-of-work";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { addTestAdminAuthorizationMiddleware } from "../../src/testing/admin-authorization";

const getPg = useDrizzlePostgresTestHarness();
const getRedis = useExclusiveRedisTestHarness();

const logger = { error() {}, warn() {} };
const oidc = {
  protocol: ClientSsoProtocol.Oidc,
  clientType: OidcClientType.Confidential,
  redirectUris: ["https://client.example/callback"],
  postLogoutRedirectUris: [],
  allowedScopes: [OidcScope.OpenId],
} as const;
async function seed(code: string) {
  await getPg()
    .db.insert(clients)
    .values({
      clientCode: code,
      clientName: "Snapshot candidate",
      clientSecret: `INTERNAL-SENTINEL-${code}`,
      status: ClientStatus.Enable,
      extAttributes: {},
      ssoSecret: "SSO-SENTINEL",
      ssoCredentialId: randomUUID(),
      ssoSecretUpdatedAt: new Date().toISOString(),
    });
}
async function failure(work: () => Promise<unknown>) {
  try {
    await work();
  } catch (error) {
    return error;
  }
  throw new Error("Expected failure");
}
function latch() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

const managed = {
  protocol: ClientSsoProtocol.CustomSso,
  callbackType: ClientSsoCallbackType.Managed,
  validRedirectUrls: ["https://app.example/work/*"],
  subjectClaims: ["subjectIdentifier"],
} satisfies ClientSsoConfig;

async function createManagedRestFixture() {
  const scope = await getRedis().openScope("admin-api", ["redis", "observer"]);
  try {
    const code = scope.clientCode("managed");
    await seed(code);
    const candidate = createClientSsoSnapshotManagement({
      clientCache: createGenericClientCacheInvalidation({ redis: scope.clients.redis }),
      db: getPg().db,
      redis: scope.clients.redis,
      logger,
    });
    const app = new Hono();
    addTestAdminAuthorizationMiddleware(app, ["iam:admin"]);
    app.onError(createErrorHandler({ ...logger, info() {} }));
    app.route("/admin", candidate.management.rest);
    const endpoint = `/admin/clients-sso/${encodeURIComponent(code)}`;
    const save = (config: unknown) =>
      app.request(`${endpoint}/protocol`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ config }),
      });
    return { scope, code, candidate, app, endpoint, save };
  } catch (error) {
    return await runWithOwnedTestResources(async (lifecycle) => {
      lifecycle.registerCleanup(() => scope.close());
      throw error;
    });
  }
}

test("managed REST save persists and publishes the strict shape without exposing credentials", async () => {
  const { scope, code, candidate, app, endpoint, save } = await createManagedRestFixture();
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => scope.close());
    await candidate.snapshots.client.acquire(code);
    const response = await save(managed);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ data: { result: { ssoConfig: managed } } });
    expect(JSON.stringify(body)).not.toContain("SENTINEL");
    const detailResponse = await app.request(endpoint);
    const detail = await detailResponse.json();
    expect(detail).toMatchObject({ data: { ssoConfig: managed } });
    const persisted = await getPg().db.select().from(clients).where(eq(clients.clientCode, code));
    expect(persisted[0]!.ssoConfig).toEqual(managed);
    const published = await candidate.snapshots.client.acquire(code);
    expect(published).toMatchObject({ kind: "present", value: { ssoConfig: managed } });
    const audits = await getPg().db.select().from(auditLogs).where(eq(auditLogs.targetCode, code));
    expect(JSON.stringify(audits)).not.toContain("SENTINEL");
  });
});

test.each([
  ["managed callbackEndpoint string", { ...managed, callbackEndpoint: "https://obsolete.example/cb" }],
  ["managed callbackEndpoint null", { ...managed, callbackEndpoint: null }],
  ["business without callbackEndpoint", { ...managed, callbackType: ClientSsoCallbackType.Business }],
])("REST rejects %s without changing saved managed configuration", async (_name, invalid) => {
  const { scope, code, save } = await createManagedRestFixture();
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => scope.close());
    const saved = await save(managed);
    expect(saved.status).toBe(200);
    const before = await getPg().db.select().from(clients).where(eq(clients.clientCode, code));
    const rejected = await save(invalid);
    expect(rejected.status).toBe(422);
    const after = await getPg().db.select().from(clients).where(eq(clients.clientCode, code));
    expect(after).toEqual(before);
  });
});

test("managed to business and back preserves the existing SSO credential", async () => {
  const { scope, candidate, code, save } = await createManagedRestFixture();
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => scope.close());
    const originalSecret = await candidate.management.service.readSecret(code);
    const saved = await save(managed);
    expect(saved.status).toBe(200);
    const business = {
      ...managed,
      callbackType: ClientSsoCallbackType.Business,
      callbackEndpoint: "https://business.example/sso/callback",
    };
    const switched = await save(business);
    expect(switched.status).toBe(200);
    const switchedBack = await save(managed);
    expect(switchedBack.status).toBe(200);
    const secret = await candidate.management.service.readSecret(code);
    expect(secret).toEqual(originalSecret);
    const persisted = await getPg().db.select().from(clients).where(eq(clients.clientCode, code));
    expect(persisted[0]!.ssoConfig).toEqual(managed);
  });
});

test("managed Snapshot repair makes a fresh reader load the strict persisted shape", async () => {
  const { scope, code, candidate, save } = await createManagedRestFixture();
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => scope.close());
    const saved = await save(managed);
    expect(saved.status).toBe(200);
    await candidate.snapshots.client.acquire(code);
    await createClientSnapshotMaintenance(scope.clients.redis).repairClient(code);
    const source = createClientSnapshotRepository(getPg().db);
    let loads = 0;
    const fresh = createClientSnapshots({
      redis: scope.clients.observer,
      source: {
        ...source,
        async loadClient(value) {
          loads++;
          return source.loadClient(value);
        },
      },
    });
    const acquired = await fresh.client.acquire(code);
    expect(loads).toBe(1);
    expect(acquired).toMatchObject({ kind: "present", value: { ssoConfig: managed } });
    const audits = await getPg().db.select().from(auditLogs).where(eq(auditLogs.targetCode, code));
    expect(JSON.stringify(audits)).not.toContain("SENTINEL");
  });
});

test("rotation authentication uses cached current credentials, retains accepted in-flight authentication and failed propagation until repair", async () => {
  const scope = await getRedis().openScope("admin-api", ["redis", "observer"]);
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => scope.close());
    const code = scope.clientCode("secret");
    await seed(code);
    const sessions = createSessionKernel({
      redis: scope.clients.redis,
      namespace: code,
      userSessionTtlSeconds: 3600,
      clientSessionTtlSeconds: 1800,
      assertOperationActive() {},
    }).forOperation({});
    const root = await sessions.createUserSession({
      subjectIdentifier: randomUUID(),
      subjectContext: "test-context",
      amr: ["pwd"],
    });
    const child = await sessions.openClientSession(root.observation, { clientId: code, protocol: "oidc" });
    if (!("value" in child)) throw new Error("Expected ClientSession");
    let unavailable = false;
    const candidate = createClientSsoSnapshotManagement({
      clientCache: createGenericClientCacheInvalidation({ redis: scope.clients.redis }),
      db: getPg().db,
      logger,

      redis: {
        async eval(script, count, ...args) {
          if (unavailable) throw new Error("invalidation unavailable");
          return scope.clients.redis.eval(script, count, ...args);
        },
      },
    });
    const source = createClientSnapshotRepository(getPg().db);
    let reads = 0;
    const observer = createClientSnapshots({
      redis: scope.clients.observer,
      source: {
        ...source,
        async loadCredential(value) {
          reads++;
          return source.loadCredential(value);
        },
      },
    });
    const authentication = createClientSecretAuthenticator(observer.credential);
    const accepted = await authentication.authenticate(code, "SSO-SENTINEL");
    const warm = await authentication.authenticate(code, "SSO-SENTINEL");
    expect(warm).toEqual(accepted);
    expect(reads).toBe(1);
    expect(JSON.stringify(accepted)).not.toContain("SENTINEL");
    const wrong = await authentication.authenticate(code, "wrong");
    expect(wrong).toBeNull();
    await candidate.management.service.rotateSecret(code);
    const current = await candidate.management.service.readSecret(code);
    const oldRejected = await authentication.authenticate(code, "SSO-SENTINEL");
    expect(oldRejected).toBeNull();
    const newAccepted = await authentication.authenticate(code, current!.secret);
    expect(newAccepted?.credentialId).toBe(current!.credentialId);
    expect(accepted?.credentialId).not.toBe(current!.credentialId);
    // Authentication already accepted by the caller remains usable without another acquisition.
    expect(accepted).toEqual(warm);
    unavailable = true;
    const error = await failure(() => candidate.management.service.rotateSecret(code));
    expect(error).toMatchObject({ code: ApiErrorCode.AdminMutationCommitted });
    const latest = await candidate.management.service.readSecret(code);
    expect(latest?.secret).not.toBe(current!.secret);
    const cachedOld = await authentication.authenticate(code, current!.secret);
    const cachedNew = await authentication.authenticate(code, latest!.secret);
    expect(cachedOld?.credentialId).toBe(current!.credentialId);
    expect(cachedNew).toBeNull();
    // Audited re-read does not invalidate or repair the still accepted cache.
    await candidate.management.service.readSecret(code);
    const stillCached = await authentication.authenticate(code, current!.secret);
    expect(stillCached).toEqual(cachedOld);
    await createClientSnapshotMaintenance(scope.clients.redis).repairClient(code);
    const repairedOld = await authentication.authenticate(code, current!.secret);
    const repairedNew = await authentication.authenticate(code, latest!.secret);
    expect(repairedOld).toBeNull();
    expect(repairedNew?.credentialId).toBe(latest!.credentialId);
    const audits = await getPg().db.select().from(auditLogs);
    expect(JSON.stringify(audits)).not.toContain(latest!.secret);
    expect(JSON.stringify(audits)).not.toContain(current!.secret);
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

test("actual PG projection and candidate Admin mutation invalidate ordinary and credential observations", async () => {
  const scope = await getRedis().openScope("admin-api", ["redis", "observer"]);
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => scope.close());
    const code = scope.clientCode("sso");
    await seed(code);
    const candidate = createClientSsoSnapshotManagement({
      clientCache: createGenericClientCacheInvalidation({ redis: scope.clients.redis }),
      db: getPg().db,
      redis: scope.clients.redis,
      logger,
    });
    const cold = await candidate.snapshots.client.acquire(code);
    const warm = await candidate.snapshots.client.acquire(code);
    const credential = await candidate.snapshots.credential.acquire(code);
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
    expect(credential).toMatchObject({
      kind: "present",
      value: { secret: "SSO-SENTINEL" },
    });
    const source = createClientSnapshotRepository(getPg().db);
    const reads = { client: 0, credential: 0 };
    const probe = createClientSnapshots({
      redis: scope.clients.observer,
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
    await probe.client.acquire(code);
    await probe.credential.acquire(code);
    expect(reads).toEqual({ client: 0, credential: 0 });
    const genericCodeKey = `cache:client:code:${code}`;
    const genericSecretKey = `cache:client:secret:INTERNAL-SENTINEL-${code}`;
    await scope.clients.redis.mset(genericCodeKey, "stale", genericSecretKey, "stale");
    const noop = await candidate.management.service.save(code, {
      clientName: "Snapshot candidate",
    });
    expect(noop.changed).toBe(false);
    const genericCached = await scope.clients.redis.mget(genericCodeKey, genericSecretKey);
    expect(genericCached).toEqual([null, null]);
    await probe.client.acquire(code);
    await probe.credential.acquire(code);
    expect(reads).toEqual({ client: 1, credential: 1 });
    await candidate.management.service.selectProtocol(code, {
      ...oidc,
      redirectUris: [...oidc.redirectUris],
      postLogoutRedirectUris: [],
      allowedScopes: [...oidc.allowedScopes],
    });
    await candidate.management.service.setEnabled(code, true);
    const enabled = await candidate.snapshots.client.acquire(code);
    expect(enabled).toMatchObject({
      kind: "present",
      value: { ssoEnabled: true, ssoConfig: oidc },
    });
    await candidate.management.service.save(code, {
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
    const detail = await candidate.management.service.detail(code);
    expect(JSON.stringify(detail)).not.toContain("SENTINEL");
  });
});

test("actual committed mutation with failed Redis propagation retains old value until explicit repair, no replay", async () => {
  const scope = await getRedis().openScope("admin-api", ["redis", "observer"]);
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => scope.close());
    const code = scope.clientCode("failure");
    await seed(code);
    let failInvalidation = false;
    const candidate = createClientSsoSnapshotManagement({
      clientCache: createGenericClientCacheInvalidation({ redis: scope.clients.redis }),
      db: getPg().db,
      logger,

      redis: {
        async eval(script, count, ...args) {
          if (failInvalidation) throw new Error("Redis unavailable");
          return scope.clients.redis.eval(script, count, ...args);
        },
      },
    });
    const observer = createClientSnapshots({
      redis: scope.clients.observer,
      source: createClientSnapshotRepository(getPg().db),
    });
    await observer.client.acquire(code);
    await observer.credential.acquire(code);
    failInvalidation = true;
    const before = await getPg().db.select().from(auditLogs);
    const error = await failure(() =>
      candidate.management.service.save(code, {
        status: ClientStatus.Maintenance,
      }),
    );
    expect(error).toMatchObject({ code: ApiErrorCode.AdminMutationCommitted });
    const committed = await getPg()
      .db.select({ status: clients.status })
      .from(clients)
      .where(eq(clients.clientCode, code));
    expect(committed[0]!.status).toBe(ClientStatus.Maintenance);
    const stillOld = await observer.client.acquire(code);
    expect(stillOld).toMatchObject({
      kind: "present",
      value: { status: ClientStatus.Enable },
    });
    const after = await getPg().db.select().from(auditLogs);
    expect(after.length).toBe(before.length + 1);
    await createClientSnapshotMaintenance(scope.clients.redis).repairClient(code);
    const repaired = await observer.client.acquire(code);
    expect(repaired).toMatchObject({
      kind: "present",
      value: { status: ClientStatus.Maintenance },
    });
  });
});

test("Custom SSO uses the observed admission policy through a committed failure and explicit repair", async () => {
  const scope = await getRedis().openScope("admin-api", ["redis", "observer"]);
  await runWithOwnedTestResources(async (lifecycle) => {
    lifecycle.registerCleanup(() => scope.close());
    const code = scope.clientCode("admission");
    await seed(code);
    await getPg().db.update(clients).set({ ssoConfig: managed, ssoEnabled: true }).where(eq(clients.clientCode, code));
    const subjectIdentifier = randomUUID();
    const [user] = await getPg()
      .db.insert(users)
      .values({
        subjectIdentifier,
        username: `snapshot-${subjectIdentifier}`,
        name: "Snapshot admission",
        userType: UserType.External,
      })
      .returning({ id: users.id });
    if (!user) throw new Error("Missing admission subject");
    const clock = { nowDate: () => new Date() };
    const random = { uuid: randomUUID };
    const projection = createCurrentUserDocumentProjectionBundle();
    const document = await projection
      .createBuilder({ db: getPg().db, clock, batchSize: 100 })
      .buildOne({ userId: user.id, sourceVersion: "1" });
    if (!document || !(await projection.createRowRepository(getPg().db).upsert(document))) {
      throw new Error("Missing published admission document");
    }

    const keyPrefix = `${code}:subject-access:`;
    const barrier = createSubjectAccessBarrier({
      store: createRedisSubjectAccessStore({ redis: scope.clients.observer, keyPrefix }),
      clock,
      random,
    });
    await createSubjectAccessBootstrap({ redis: scope.clients.observer, keyPrefix, random }).seedMany(
      [{ subjectIdentifier, state: "enabled" }],
      clock.nowDate(),
    );
    const operations = createSubjectAccessOperations({
      barrier,
      revocation: {
        async revokePrincipalSession() {
          throw new Error("Unexpected Subject Access revocation");
        },
        async revokeUserSessions() {
          throw new Error("Unexpected Subject Access revocation");
        },
      },
    });
    const kernel = createSessionKernel<SubjectAccessOperation>({
      redis: scope.clients.observer,
      namespace: code,
      userSessionTtlSeconds: 3600,
      clientSessionTtlSeconds: 1800,
      assertOperationActive: requireSubjectAccessOperation,
    });
    const root = await operations.run(async (operation) => {
      const permission = await operation.acquireForAuthentication(subjectIdentifier);
      return kernel.forOperation(operation).createUserSession({
        subjectIdentifier,
        subjectContext: operation.getSubjectContext(permission),
        amr: ["pwd"],
      });
    });

    const source = createClientSnapshotRepository(getPg().db);
    const observer = createClientSnapshots({ redis: scope.clients.observer, source });
    const reached = latch();
    const resume = latch();
    let pauseNext = false;
    const evaluator = createApplicationAdmissionEvaluator(getPg().db);
    const authorization = createCustomSsoAuthorization({
      kernel,
      clients: observer.client,
      redis: scope.clients.observer,
      namespace: code,
      codeTtlSeconds: 60,
      continuationTtlSeconds: 60,
      redirectUrls: createSsoRedirectUrlValidator({ logger }),
      admission: {
        async evaluate(input) {
          if (pauseNext) {
            pauseNext = false;
            reached.release();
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
    let failInvalidation = false;
    const admission = createClientAdmissionManagement({
      db: getPg().db,
      adminClientCodes: [],
      logger,
      invalidation: createClientSnapshots({
        source,
        redis: {
          async eval(script, count, ...args) {
            if (failInvalidation) throw new Error("Redis unavailable");
            return scope.clients.redis.eval(script, count, ...args);
          },
        },
      }),
    });
    const admin = new Hono();
    addTestAdminAuthorizationMiddleware(admin);
    admin.onError(createErrorHandler({ ...logger, info() {} }));
    admin.route("/admin", createClientAdmissionAdapter(admission).rest);
    const endpoint = `/admin/clients/${encodeURIComponent(code)}/admission`;
    const write = (suffix: string, data: unknown) =>
      admin.request(`${endpoint}${suffix}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(data),
      });

    const initial = await observer.client.acquire(code);
    expect(initial).toMatchObject({ kind: "present", value: { admissionEnabled: false, admissionFilter: null } });
    expect(await authorize("disabled")).toMatchObject({ kind: "granted", code: expect.any(String), state: "disabled" });
    const filter = { field: "username", op: "eq", value: "admission-sentinel" } as const;
    expect((await write("", { filter })).status).toBe(200);
    const saved = await observer.client.acquire(code);
    expect(saved).toMatchObject({ kind: "present", value: { admissionEnabled: false, admissionFilter: filter } });
    expect((await write("/enabled", { enabled: true })).status).toBe(200);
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
        resume.release();
        await settled;
      }),
    );
    await Promise.race([
      reached.promise,
      inFlight.then(() => {
        throw new Error("Expected admission evaluation to pause");
      }),
    ]);

    failInvalidation = true;
    const failed = await write("/enabled", { enabled: false });
    expect(failed.status).toBe(500);
    expect(await failed.json()).toMatchObject({ code: ApiErrorCode.AdminMutationCommitted });
    const detail = await admin.request(endpoint);
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({ data: { enabled: false, filter } });
    expect(await observer.client.acquire(code)).toEqual(enabled);
    expect(await authorize("stale")).toEqual(denied);

    await createClientSnapshotMaintenance(scope.clients.redis).repairClient(code);
    const repaired = await observer.client.acquire(code);
    expect(repaired).toMatchObject({ kind: "present", value: { admissionEnabled: false, admissionFilter: filter } });
    expect(await authorize("repaired")).toMatchObject({ kind: "granted", code: expect.any(String), state: "repaired" });
    resume.release();
    expect(await inFlight).toEqual(denied);
    const audits = await getPg()
      .db.select()
      .from(auditLogs)
      .where(eq(auditLogs.targetCode, code))
      .orderBy(auditLogs.id);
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

for (const operation of ["save", "rotateSecret"] as const) {
  test(`Unknown COMMIT ${operation} keeps original error, actual mutation is not replayed and both caches invalidate`, async () => {
    const scope = await getRedis().openScope("admin-api", ["redis", "observer"]);
    await runWithOwnedTestResources(async (lifecycle) => {
      lifecycle.registerCleanup(() => scope.close());
      const code = scope.clientCode("unknown");
      await seed(code);
      const snapshots = createClientSnapshots({
        redis: scope.clients.redis,
        source: createClientSnapshotRepository(getPg().db),
      });
      await snapshots.client.acquire(code);
      await snapshots.credential.acquire(code);
      const original = new Error("commit acknowledgement lost");
      let transactions = 0;
      let invalidations = 0;
      const service = createClientSsoService({
        client: createClientSsoRepository(getPg().db),
        logger,

        credentials: {
          create: () => ({
            secret: "unknown-commit-current",
            id: randomUUID(),
            updatedAt: new Date().toISOString(),
          }),
        },
        invalidation: {
          async invalidateClient(value) {
            invalidations++;
            await snapshots.invalidateClient(value);
          },
        },
        uow: createUnitOfWork({
          db: {
            async transaction<T>(work: (tx: DbClient) => Promise<T>): Promise<T> {
              transactions++;
              await getPg().db.transaction(work);
              throw original;
            },
          },
          logger,
          createTxPorts: (tx) => ({
            client: createClientSsoRepository(tx),
            audit: createAdminAuditService({
              auditRepository: createAuditRepository(tx),
            }),
          }),
        }),
      });
      const error = await failure(() =>
        operation === "save" ? service.save(code, { status: ClientStatus.Disable }) : service.rotateSecret(code),
      );
      expect(error).toBe(original);
      expect(transactions).toBe(1);
      expect(invalidations).toBe(1);
      const observed = await snapshots.client.acquire(code);
      expect(observed).toMatchObject({
        kind: "present",
        value: { status: operation === "save" ? ClientStatus.Disable : ClientStatus.Enable },
      });
      const credential = await snapshots.credential.acquire(code);
      expect(credential).toMatchObject({
        kind: "present",
        value: {
          secret: operation === "save" ? "SSO-SENTINEL" : "unknown-commit-current",
        },
      });
      const audits = await getPg().db.select().from(auditLogs).where(eq(auditLogs.targetCode, code));
      expect(audits).toHaveLength(1);
    });
  });
}

for (const kind of ["client", "credential"] as const) {
  test(`actual PG ${kind} late read cannot republish after successful Admin invalidation`, async () => {
    const scope = await getRedis().openScope("admin-api", ["redis", "observer"]);
    const reached = latch();
    const resume = latch();
    await runWithOwnedTestResources(async (lifecycle) => {
      lifecycle.registerCleanup(() => scope.close());
      const code = scope.clientCode("late");
      await seed(code);
      const source = createClientSnapshotRepository(getPg().db);
      const method = kind === "client" ? "loadClient" : "loadCredential";
      let once = true;
      let loads = 0;
      const snapshots = createClientSnapshots({
        redis: scope.clients.redis,
        source: {
          ...source,
          [method]: async (value: string) => {
            loads++;
            const row = await source[method](value);
            if (once) {
              once = false;
              reached.release();
              await resume.promise;
            }
            return row;
          },
        },
      });
      const pending = snapshots[kind].acquire(code);
      const pendingSettled = Promise.allSettled([pending]);
      lifecycle.registerCleanup(
        getRedis().registerStopExecutor(async () => {
          resume.release();
          await pendingSettled;
        }),
      );
      await reached.promise;
      const admin = createClientSsoSnapshotManagement({
        clientCache: createGenericClientCacheInvalidation({ redis: scope.clients.redis }),
        db: getPg().db,
        redis: scope.clients.observer,
        logger,
      });
      if (kind === "credential") await admin.management.service.rotateSecret(code);
      else await admin.management.service.save(code, { status: ClientStatus.Maintenance });
      resume.release();
      const observed = await pending;
      expect(observed.kind).toBe("present");
      expect(loads).toBe(2);
      const current = await snapshots.client.acquire(code);
      expect(current).toMatchObject({
        kind: "present",
        value: { status: kind === "credential" ? ClientStatus.Enable : ClientStatus.Maintenance },
      });
      if (kind === "credential") {
        const credential = await snapshots.credential.acquire(code);
        expect(credential.kind).toBe("present");
        if (credential.kind === "present") expect(credential.value.secret).not.toBe("SSO-SENTINEL");
      }
      expect(once).toBe(false);
    });
  });
}
