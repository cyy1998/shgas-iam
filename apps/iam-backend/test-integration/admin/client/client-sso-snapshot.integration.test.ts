import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createApplicationAdmissionEvaluator } from "@backend/documents/core/user/admission";
import { createCurrentUserDocumentProjectionBundle } from "@backend/documents/core/user/worker";
import { createClientSnapshots } from "@backend/identity/client-snapshot/composition";
import { createClientSecretAuthenticator } from "@backend/identity/client-snapshot/credentials";
import { createGenericClientCacheInvalidation } from "@backend/identity/client-snapshot/generic-cache";
import { createSessionKernel } from "@backend/identity/session-kernel";
import type { SubjectAccessOperation } from "@backend/identity/subject-access";
import {
  createSubjectAccessBarrier,
  createSubjectAccessOperations,
  requireSubjectAccessOperation,
} from "@backend/identity/subject-access";
import { createRedisSubjectAccessStore, createSubjectAccessBootstrap } from "@backend/identity/subject-access/redis";
import { createClientSnapshotRepository } from "@backend/platform/db/client-snapshot";
import { clients } from "@backend/platform/db/schema/public";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedClient, seedUser } from "@backend/platform/db/testing/seed";
import { createErrorHandler } from "@backend/platform/http/middlewares/error-handler";
import { createCustomSsoAuthorization } from "@backend/protocols/custom-sso/protocol/authorization";
import { createSsoRedirectUrlValidator } from "@backend/protocols/custom-sso/redirect-url.validator";
import { createClientAdmissionManagement, createClientSsoSnapshotManagement } from "@backend/surfaces/admin/bootstrap";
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
import {
  ClientSsoCallbackType,
  ClientSsoProtocol,
  ClientStatus,
  OidcClientType,
  OidcScope,
  UserType,
} from "@iam/contracts-core";
import { useExclusiveRedisTestHarness } from "@iam/test-support/bun-redis";
import { type OwnedTestResourceLifecycle, runWithOwnedTestResources } from "@iam/test-support/external-test-resources";
import { eq } from "drizzle-orm";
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
  return createClientSsoSnapshotManagement({
    clientCache: createGenericClientCacheInvalidation({ redis: scope.clients.redis }),
    db: getPg().db,
    redis: scope.clients.redis,
    logger,
  });
}

function readSnapshots(redis: Parameters<typeof createClientSnapshots>[0]["redis"]) {
  return createClientSnapshots({ redis, source: createClientSnapshotRepository(getPg().db) });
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
  await seedClient(getPg().db, {
    clientCode: code,
    clientName: "Snapshot candidate",
    clientSecret: `INTERNAL-SENTINEL-${code}`,
    ssoSecret: "SSO-SENTINEL",
    ssoCredentialId: randomUUID(),
    ssoSecretUpdatedAt: new Date().toISOString(),
  });
}

const managed = {
  protocol: ClientSsoProtocol.CustomSso,
  callbackType: ClientSsoCallbackType.Managed,
  validRedirectUrls: ["https://app.example/work/*"],
  subjectClaims: ["subjectIdentifier"],
} satisfies ClientSsoConfig;

test("managed SSO configuration persists, rejects invalid changes, preserves credentials, and invalidates its Snapshot", async () => {
  await withSnapshotRedis(async (scope) => {
    const code = scope.clientCode("managed");
    const { db } = getPg();
    await seed(code);
    const candidate = snapshotManagement(scope);
    const app = new Hono();
    addTestAdminAuthorizationMiddleware(app);
    app.onError(createErrorHandler({ ...logger, info() {} }));
    mountAdminRpc(app, { clientSso: createClientSsoAdapter(candidate.management).trpc });
    const save = (config: unknown) =>
      requestAdminMutation(app, "admin.clientSso.selectProtocol", { clientCode: code, data: { config } });
    const stored = () => db.select().from(clients).where(eq(clients.clientCode, code));

    await candidate.snapshots.client.acquire(code);
    const originalSecret = await candidate.management.readSecret(code);
    const response = await save(managed);
    expect(response.status).toBe(200);
    const body = await readAdminResult(response);
    expect(body).toMatchObject({ result: { ssoConfig: managed } });
    expect(JSON.stringify(body)).not.toContain("SENTINEL");
    const detail = await requestAdminQuery(app, "admin.clientSso.detail", { clientCode: code });
    expect(await readAdminResult(detail)).toMatchObject({ ssoConfig: managed });
    const persisted = await stored();
    expect(persisted[0]?.ssoConfig).toEqual(managed);
    const published = await candidate.snapshots.client.acquire(code);
    expect(published).toMatchObject({ kind: "present", value: { ssoConfig: managed } });

    for (const invalid of [
      { ...managed, callbackEndpoint: "https://obsolete.example/cb" },
      { ...managed, callbackEndpoint: null },
      { ...managed, callbackType: ClientSsoCallbackType.Business },
    ]) {
      const rejected = await save(invalid);
      expect(rejected.status).toBe(400);
      expect(await stored()).toEqual(persisted);
    }

    const business = {
      ...managed,
      callbackType: ClientSsoCallbackType.Business,
      callbackEndpoint: "https://business.example/sso/callback",
    };
    for (const config of [business, managed]) {
      const saved = await save(config);
      expect(saved.status).toBe(200);
    }
    expect(await candidate.management.readSecret(code)).toEqual(originalSecret);
    expect((await stored())[0]?.ssoConfig).toEqual(managed);

    const acquired = await readSnapshots(scope.clients.observer).client.acquire(code);
    expect(acquired).toMatchObject({ kind: "present", value: { ssoConfig: managed } });
    const audits = await db.query.auditLogs.findMany({ where: { targetCode: code } });
    expect(JSON.stringify(audits)).not.toContain("SENTINEL");
  });
});

test("rotation authentication uses cached current credentials, retains accepted in-flight authentication", async () => {
  await withSnapshotRedis(async (scope) => {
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
    const candidate = snapshotManagement(scope);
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
    await candidate.management.rotateSecret(code);
    const current = await candidate.management.readSecret(code);
    if (!current) throw new Error("Expected the rotated SSO credential");
    const oldRejected = await authentication.authenticate(code, "SSO-SENTINEL");
    expect(oldRejected).toBeNull();
    const newAccepted = await authentication.authenticate(code, current.secret);
    expect(newAccepted?.credentialId).toBe(current.credentialId);
    expect(accepted?.credentialId).not.toBe(current.credentialId);
    // Authentication already accepted by the caller remains usable without another acquisition.
    expect(accepted).toEqual(warm);
    const audits = await getPg().db.query.auditLogs.findMany();
    expect(JSON.stringify(audits)).not.toContain(current.secret);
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
  await withSnapshotRedis(async (scope) => {
    const code = scope.clientCode("sso");
    await seed(code);
    const candidate = snapshotManagement(scope);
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
    const genericCodeKey = `client-cache:v1:code:${code}`;
    const genericSecretKey = `client-cache:v1:secret:INTERNAL-SENTINEL-${code}`;
    await scope.clients.redis.mset(genericCodeKey, "stale", genericSecretKey, "stale");
    const noop = await candidate.management.save(code, {
      clientName: "Snapshot candidate",
    });
    expect(noop.changed).toBe(false);
    const genericCached = await scope.clients.redis.mget(genericCodeKey, genericSecretKey);
    expect(genericCached).toEqual([null, null]);
    await probe.client.acquire(code);
    await probe.credential.acquire(code);
    expect(reads).toEqual({ client: 1, credential: 1 });
    await candidate.management.selectProtocol(code, {
      ...oidc,
      redirectUris: [...oidc.redirectUris],
      postLogoutRedirectUris: [],
      allowedScopes: [...oidc.allowedScopes],
    });
    await candidate.management.setEnabled(code, true);
    const enabled = await candidate.snapshots.client.acquire(code);
    expect(enabled).toMatchObject({
      kind: "present",
      value: { ssoEnabled: true, ssoConfig: oidc },
    });
    await candidate.management.save(code, {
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
    const detail = await candidate.management.detail(code);
    expect(JSON.stringify(detail)).not.toContain("SENTINEL");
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
    const app = new Hono();
    addTestAdminAuthorizationMiddleware(app);
    app.onError(createErrorHandler({ ...logger, info() {} }));
    mountAdminRpc(app, { clientSso: createClientSsoAdapter(candidate.management).trpc });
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
    await getPg().db.update(clients).set({ ssoConfig: managed, ssoEnabled: true }).where(eq(clients.clientCode, code));
    const subjectIdentifier = randomUUID();
    const user = await seedUser(getPg().db, {
      subjectIdentifier,
      username: `snapshot-${subjectIdentifier}`,
      name: "Snapshot admission",
      userType: UserType.External,
    });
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
    const reached = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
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
    const admission = createClientAdmissionManagement({
      db: getPg().db,
      adminClientCodes: [],
      logger,
      invalidation: createClientSnapshots({ source, redis: scope.clients.redis }),
    });
    const admin = new Hono();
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
