import { expect, mock, test } from "bun:test";
import {
  bindClientAdminTransaction,
  createClientAdmin,
  createClientRepository,
  toAdminClientRecord,
  toClientAdminDetailDto,
} from "@backend/directory/client/admin";
import { createSourceUnitOfWork, type DbTransaction } from "@backend/platform/db";
import { clientDelegations, clients, roles } from "@backend/platform/db/schema/public";
import { seedClient, useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedRole, testSsoPeppers } from "@backend/platform/db/testing/seed";
import { createErrorHandler } from "@backend/platform/http/middlewares/error-handler";
import { createUnitOfWork } from "@backend/platform/unit-of-work";
import type { AdminBindings } from "@backend/surfaces/admin/middlewares/admin-bindings";
import { createClientSsoAdapter } from "@backend/surfaces/admin/routes/admin/client-sso/client-sso.adapter";
import { addTestAdminAuthorizationMiddleware } from "@backend/surfaces/admin/testing/admin-authorization";
import { mountAdminRpc, requestAdminMutation, requestAdminQuery } from "@backend/surfaces/admin/testing/admin-rpc";
import type { ClientSsoConfig } from "@iam/contracts-core";
import {
  ClientSsoProtocol,
  ClientStatus,
  OidcClientType,
  OidcScope,
  OidcTokenEndpointAuthMethod,
} from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { captureRejection } from "@iam/test-support/assertions";
import { eq } from "drizzle-orm";
import { Hono } from "hono";

const getPg = useDrizzlePostgresTestHarness();
const logger = { error: mock(() => undefined), warn: mock(() => undefined) };
const oidc = {
  protocol: ClientSsoProtocol.Oidc,
  clientType: OidcClientType.Confidential,
  redirectUris: ["https://rp.example/cb"],
  postLogoutRedirectUris: [],
  allowedScopes: [OidcScope.OpenId],
} satisfies ClientSsoConfig;
const custom = {
  protocol: ClientSsoProtocol.CustomSso,
  callbackEndpoints: ["https://rp.example/cb"],
  validRedirectUrls: ["https://rp.example/*"],
  subjectClaims: ["subjectIdentifier"],
} satisfies ClientSsoConfig;

async function seed() {
  const row = await seedClient(getPg().db, {
    clientCode: "portal",
    clientName: "Portal",
    clientSecret: "internal-stable",
    status: ClientStatus.Enable,
    extAttributes: {},
  });
  await seedRole(getPg().db, {
    clientId: row.id,
    roleCode: "portal:reader",
    roleName: "Reader",
  });
  return row;
}
async function facts() {
  return {
    slots: await getPg().db.query.clientSsoSecrets.findMany({ orderBy: { credentialId: "asc" } }),
    clients: await getPg().db.query.clients.findMany(),
    audits: await getPg().db.query.auditLogs.findMany(),
  };
}

const noopCache = {
  invalidateRuntimeSnapshot: async () => undefined,
  invalidateClient: async () => undefined,
  invalidateUpdatedClient: async () => undefined,
};

function system() {
  const invalidateClient = mock(async (_code: string) => undefined);
  const service = createClientAdmin({
    clientSsoSecretPeppers: testSsoPeppers,
    clientRepository: createClientRepository(getPg().db),
    uow: createSourceUnitOfWork(getPg().db, logger),
    clientCache: { ...noopCache, invalidateRuntimeSnapshot: invalidateClient },
  }).sso;
  return { service, ...createClientSsoAdapter(service), invalidateClient };
}

test.each([
  [1, "2000-01-01", "2001-01-01"],
  [2, "2000-01-01", "2001-01-01"],
  [1, "2099-01-01", "2100-01-01"],
  [2, "2099-01-01", "2100-01-01"],
])("Client deletion refuses open Delegation status %s from %s until %s", async (status, start, end) => {
  const client = await seed();
  const [delegation] = await getPg()
    .db.insert(clientDelegations)
    .values({
      delegatorUserId: 900,
      delegateeUserId: 901,
      clientId: client!.id,
      organizationScopeId: 900,
      status,
      startTime: new Date(start),
      endTime: new Date(end),
    })
    .returning();
  const revokeClientSessions = mock(async (_code: string) => undefined);
  const command = createClientAdmin({
    clientSsoSecretPeppers: testSsoPeppers,
    clientRepository: createClientRepository(getPg().db),
    uow: createSourceUnitOfWork(getPg().db, logger),
    clientCache: noopCache,
    revokeClientSessionsByClientCode: (_tx, code) => revokeClientSessions(code),
  });
  const before = await facts();
  const blocked = await captureRejection(command.deleteClient("portal"));
  expect(blocked).toMatchObject({ code: "CLIENT.HAS_OPEN_DELEGATION", httpStatus: 409 });
  expect(await facts()).toEqual(before);
  expect(revokeClientSessions).not.toHaveBeenCalled();
  await getPg().db.update(clientDelegations).set({ status: 3 }).where(eq(clientDelegations.id, delegation!.id));
  const ended = await getPg().db.select().from(clientDelegations);
  const rolesStillBlock = await captureRejection(command.deleteClient("portal"));
  expect(rolesStillBlock).toMatchObject({ code: "CLIENT.HAS_ROLE" });
  await getPg().db.update(roles).set({ isDelete: true }).where(eq(roles.clientId, client!.id));
  const removed = await command.deleteClient("portal");
  expect(removed).toEqual({ changed: true, result: null });
  expect(await getPg().db.select().from(clientDelegations)).toEqual(ended);
  expect(revokeClientSessions).toHaveBeenCalledTimes(1);
});
test("Client deletion rolls back when session termination fails", async () => {
  const client = await seed();
  await getPg().db.update(roles).set({ isDelete: true }).where(eq(roles.clientId, client.id));
  const failure = new Error("Session update failed");
  const warn = mock(() => undefined);
  const revokeClientSessions = mock(async (_code: string) => {
    throw failure;
  });
  const command = createClientAdmin({
    clientSsoSecretPeppers: testSsoPeppers,
    clientRepository: createClientRepository(getPg().db),
    uow: createSourceUnitOfWork(getPg().db, { warn }),
    clientCache: noopCache,
    revokeClientSessionsByClientCode: (_tx, code) => revokeClientSessions(code),
  });

  expect(await captureRejection(command.deleteClient(client.clientCode))).toBe(failure);
  expect((await facts()).clients).toMatchObject([{ clientCode: client.clientCode, isDelete: false }]);
  expect(revokeClientSessions).toHaveBeenCalledWith(client.clientCode);
  expect(warn).not.toHaveBeenCalled();
});

function http(candidate: ReturnType<typeof createClientSsoAdapter>, rolesForActor = ["iam:admin"]) {
  const app = new Hono<AdminBindings>();
  addTestAdminAuthorizationMiddleware(app, { roles: rolesForActor });
  app.onError(createErrorHandler({ ...logger, info: mock(() => undefined) }));
  mountAdminRpc(app, { clientSso: candidate.trpc });
  return app;
}
async function request(
  app: ReturnType<typeof http>,
  operation: "save" | "selectProtocol" | "setEnabled",
  data: unknown,
) {
  const response = await requestAdminMutation(app, `admin.clientSso.${operation}`, { clientCode: "portal", data });
  return { status: response.status, body: await response.json() };
}

test("ordinary profile no-op omits audit but explicit same-status intent is audited without rewriting the row", async () => {
  await seed();
  const candidate = system();
  const app = http(candidate);
  const before = await facts();
  const profile = await request(app, "save", { clientName: "Portal" });
  expect(profile.status).toBe(200);
  expect(JSON.stringify(profile.body)).toContain('"changed":false');
  expect(await facts()).toEqual(before);

  const status = await request(app, "save", { status: ClientStatus.Enable });
  expect(status.status).toBe(200);
  expect(JSON.stringify(status.body)).toContain('"changed":false');
  const afterStatus = await facts();
  expect(afterStatus.clients).toEqual(before.clients);
  expect(afterStatus.audits).toHaveLength(1);
  expect(afterStatus.audits[0]).toMatchObject({
    action: "admin.client.update",
    details: { changed: false, status: ClientStatus.Enable, changedFields: ["status"] },
  });
  expect(candidate.invalidateClient).toHaveBeenCalledTimes(2);
});

test("candidate selects/enables/switches with PG transactions and preserves business identity/current credential", async () => {
  const original = await seed();
  const candidate = system();
  const app = http(candidate);
  const none = await candidate.service.detail("portal");
  expect(none).toMatchObject({
    ssoConfig: null,
    ssoEnabled: false,
    hasSsoSecret: false,
  });
  const denied = await request(app, "setEnabled", {
    enabled: true,
  });
  expect(denied.status).toBe(400);
  const selected = await request(app, "selectProtocol", {
    config: oidc,
  });
  expect(selected.status).toBe(200);
  const configured = await facts();
  expect(configured.slots).toHaveLength(1);
  const issued = selected.body.result.data.issuedSecret;
  expect(issued.credentialId).toBe(configured.slots[0]?.credentialId);
  expect(issued.secret).toBeString();
  expect(selected.body.result.data).toMatchObject({
    ssoConfig: oidc,
    hasSsoSecret: true,
    ssoSecretState: {
      current: { credentialId: issued.credentialId, createdAt: issued.createdAt },
      previous: null,
    },
  });
  expect(selected.body.result.data.ssoSecretState.current).not.toHaveProperty("secret");
  expect(configured.slots[0]?.digest).toHaveLength(32);
  const enabled = await request(app, "setEnabled", {
    enabled: true,
  });
  expect(enabled.status).toBe(200);
  const switched = await request(app, "selectProtocol", {
    config: custom,
  });
  expect(switched.status).toBe(200);
  const saved = await request(app, "save", {
    clientName: "Renamed",
    status: ClientStatus.Maintenance,
  });
  expect(saved.status).toBe(200);
  const after = await facts();
  const roleRows = await getPg().db.query.roles.findMany();
  expect(roleRows).toMatchObject([{ clientId: original.id, roleCode: "portal:reader" }]);
  expect(after.clients[0]).toMatchObject({
    id: original.id,
    clientCode: "portal",
    clientSecret: "internal-stable",
    ssoConfig: custom,
    ssoEnabled: true,
  });
  const plain = JSON.stringify([
    configured.slots,
    enabled.body,
    switched.body,
    saved.body,
    after.audits,
    await candidate.service.detail("portal"),
    toClientAdminDetailDto({ ...after.clients[0], hasSsoSecret: after.slots.length > 0 }),
    toAdminClientRecord({ ...after.clients[0], hasSsoSecret: after.slots.length > 0 }),
  ]);
  expect(plain).not.toContain(issued.secret);
  expect(after.slots).toEqual(configured.slots);
  const paused = await request(app, "setEnabled", {
    enabled: false,
  });
  expect(paused.status).toBe(200);
  const resumed = await request(app, "setEnabled", {
    enabled: true,
  });
  expect(resumed.status).toBe(200);
  const removed = await request(app, "selectProtocol", {
    config: null,
  });
  expect(removed.status).toBe(200);
  const final = await facts();
  expect(final.slots).toEqual(configured.slots);
  expect(final.clients[0]).toMatchObject({
    ssoConfig: null,
    ssoEnabled: false,
    clientSecret: "internal-stable",
  });
  expect(candidate.invalidateClient).toHaveBeenCalledTimes(7);
});
test("denies HR protocol changes before writing", async () => {
  await seed();
  const candidate = system();
  const before = await facts();
  expect((await request(http(candidate, ["iam:hr"]), "selectProtocol", { config: oidc })).status).toBe(403);
  expect(await facts()).toEqual(before);
  expect(candidate.invalidateClient).not.toHaveBeenCalled();
});

test("Admin persists Confidential OIDC overrides and repeated saves leave the configuration unchanged", async () => {
  await seed();
  const candidate = system();
  await candidate.service.selectProtocol("portal", oidc);
  const defaults = await candidate.service.selectProtocol("portal", {
    ...oidc,
    tokenEndpointAuthMethods: [
      OidcTokenEndpointAuthMethod.ClientSecretPost,
      OidcTokenEndpointAuthMethod.ClientSecretBasic,
    ],
    pkceRequired: true,
  });
  expect(defaults.changed).toBe(false);
  const config = {
    ...oidc,
    tokenEndpointAuthMethod: OidcTokenEndpointAuthMethod.ClientSecretPost,
    pkceRequired: false,
  };
  const app = http(candidate);
  const selected = await request(app, "selectProtocol", { config });
  expect(selected.status).toBe(200);
  const normalized = {
    ...oidc,
    tokenEndpointAuthMethods: [OidcTokenEndpointAuthMethod.ClientSecretPost],
    pkceRequired: false,
  };
  expect((await candidate.service.detail("portal")).ssoConfig).toEqual(normalized);
  const before = await facts();
  expect(before.clients[0]?.ssoConfig).toEqual(normalized);
  const repeated = await candidate.service.selectProtocol("portal", normalized);
  expect(repeated.changed).toBe(false);
  expect((await facts()).clients).toEqual(before.clients);
});

test("no-op normalizes config, audits intent, preserves timestamps; cache invalidation failure still returns success", async () => {
  await seed();
  const candidate = system();
  await candidate.service.selectProtocol("portal", {
    ...oidc,
    allowedScopes: [OidcScope.Profile, OidcScope.OpenId],
  });
  const before = await facts();
  const noop = await candidate.service.selectProtocol("portal", {
    ...oidc,
    allowedScopes: [OidcScope.OpenId, OidcScope.Profile],
  });
  expect(noop.changed).toBe(false);
  const after = await facts();
  expect(after.clients).toEqual(before.clients);
  expect(after.audits.at(-1)?.details).toMatchObject({ changed: false });
  candidate.invalidateClient.mockImplementation(async () => {
    throw new Error("cache unavailable");
  });
  const committed = await request(http(candidate), "selectProtocol", {
    config: custom,
  });
  expect(committed.status).toBe(200);
  const committedFacts = await facts();
  expect(committedFacts.clients[0]!.ssoConfig).toEqual(custom);
  expect(committedFacts.audits).toHaveLength(3);
});

test("PostgreSQL rejects invalid enabled and protocol configurations", async () => {
  await seed();
  for (const patch of [
    { ssoEnabled: true },
    { ssoConfig: { protocol: "other" } },
    { ssoConfig: { ...custom, mode: "gateway" } },
    { ssoConfig: { ...custom, unexpectedConfiguration: { enabled: true } } },
  ]) {
    expect(
      await captureRejection(
        getPg()
          .db.update(clients)
          .set(patch as never),
      ),
    ).toBeDefined();
  }
  const after = await facts();
  expect(after.clients[0]!.ssoConfig).toBeNull();
});

type ClientSsoTransactionPorts = ReturnType<typeof bindClientAdminTransaction>;

function decoratedService(decorate: (tx: ClientSsoTransactionPorts) => ClientSsoTransactionPorts) {
  return createClientAdmin(
    {
      clientSsoSecretPeppers: testSsoPeppers,
      clientRepository: createClientRepository(getPg().db),
      clientCache: noopCache,
      uow: createSourceUnitOfWork(getPg().db, logger),
    },
    (tx) => decorate(bindClientAdminTransaction(tx)),
  ).sso;
}

test("rotation requires explicit overlap replacement, protects mutations and audits only metadata", async () => {
  await seed();
  const candidate = system();
  const { service } = candidate;
  const target = { clientCode: "portal" };
  const initial = await service.selectProtocol("portal", oidc);
  const rotated = await service.rotateSecret(target);
  if (!initial.issuedSecret || !rotated.previousCredential) throw new Error("Expected overlapping credentials");
  expect(rotated.previousCredential.credentialId).toBe(initial.issuedSecret.credentialId);
  expect(Date.parse(rotated.previousCredential.expiresAt) - Date.parse(rotated.createdAt)).toBe(24 * 3600_000);
  const before = await facts();
  expect(await captureRejection(service.rotateSecret(target))).toMatchObject({
    code: DirectoryErrorCode.AdminClientSsoSecretOverlapActive,
    httpStatus: 409,
  });
  for (const op of ["rotateSecret", "revokePreviousSecret", "revokeAllSecrets"]) {
    const denied = await requestAdminMutation(http(candidate, ["iam:hr-admin"]), `admin.clientSso.${op}`, target);
    expect(denied.status).toBe(403);
  }
  expect(await facts()).toEqual(before);
  const forced = await service.rotateSecret({ ...target, forceReplacePrevious: true, overlapHours: 1 });
  if (!forced.previousCredential) throw new Error("Expected replacement overlap");
  expect(forced.previousCredential.credentialId).toBe(rotated.credentialId);
  expect(Date.parse(forced.previousCredential.expiresAt) - Date.parse(forced.createdAt)).toBe(3600_000);
  const after = await facts();
  expect(after.slots.find((row) => row.credentialId === initial.issuedSecret?.credentialId)?.revokedAt).toBeString();
  expect(after.audits.at(-1)?.details).toMatchObject({
    credentialId: forced.credentialId,
    previousCredentialId: rotated.credentialId,
    overlapHours: 1,
    forcedOverlapReplace: true,
  });
  expect(after.clients[0]?.clientSecret).toBe("internal-stable");
  const audits = JSON.stringify(after.audits);
  for (const secret of [initial.issuedSecret.secret, rotated.secret, forced.secret])
    expect(audits).not.toContain(secret);
  expect(audits).not.toContain("digest");
  expect(await service.revokeAllSecrets(target)).toEqual({ revokedCount: 2 });
  expect((await service.detail("portal")).hasSsoSecret).toBe(false);
  const enabled = await service.setEnabled("portal", true);
  expect(enabled.issuedSecret?.secret).toBeString();
  expect((await service.setEnabled("portal", true)).issuedSecret).toBeNull();
  const afterEnableRotate = await service.rotateSecret(target);
  await getPg()
    .sql`update client_sso_secret set created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' where client_code = 'portal' and slot = 'previous' and revoked_at is null`;
  expect(await service.revokeAllSecrets(target)).toEqual({ revokedCount: 1 });
  const finalFacts = await facts();
  expect(finalFacts.audits.at(-1)?.details).toMatchObject({
    revokedCredentialIds: [afterEnableRotate.credentialId],
  });
  expect(finalFacts.slots.filter((row) => row.revokedAt === null)).toEqual([]);
});

test("Secret rotation and profile save serialize on the same row without overwriting credentials; rotation audit rollback preserves old current", async () => {
  await seed();
  await system().service.selectProtocol("portal", oidc);
  let release!: () => void;
  let acquired!: () => void;
  const holding = new Promise<void>((resolve) => {
    release = resolve;
  });
  const locked = new Promise<void>((resolve) => {
    acquired = resolve;
  });
  let first = true;
  const service = decoratedService((tx) => ({
    ...tx,
    clientRepository: {
      ...tx.clientRepository,
      async lockClient(code, includeDeleted) {
        const row = await tx.clientRepository.lockClient(code, includeDeleted);
        if (first) {
          first = false;
          acquired();
          await holding;
        }
        return row;
      },
    },
  }));
  const rotate = service.rotateSecret({ clientCode: "portal" });
  await locked;
  const save = service.save("portal", { clientName: "Concurrent edit" });
  release();
  const [rotation] = await Promise.all([rotate, save]);
  const before = await facts();
  expect(before.slots.find((row) => row.slot === "current")?.credentialId).toBe(rotation.credentialId);
  expect(before.clients[0]).toMatchObject({
    clientName: "Concurrent edit",
    clientSecret: "internal-stable",
  });
  const broken = decoratedService((tx) => ({
    ...tx,
    auditService: {
      async recordAuditLog() {
        throw new Error("audit unavailable");
      },
    },
  }));
  expect(
    await captureRejection(broken.rotateSecret({ clientCode: "portal", forceReplacePrevious: true })),
  ).toBeInstanceOf(Error);
  expect(await facts()).toEqual(before);
});
test("audit failure rolls configuration and initial secret back in the same transaction", async () => {
  await seed();
  const before = await facts();
  const service = decoratedService((tx) => ({
    ...tx,
    auditService: {
      recordAuditLog: async () => {
        throw new Error("audit failed");
      },
    },
  }));
  expect(await captureRejection(service.selectProtocol("portal", oidc))).toBeInstanceOf(Error);
  expect(await facts()).toEqual(before);
});
test("same-row lock serializes concurrent protocol selection and creates exactly one initial credential", async () => {
  await seed();
  let release!: () => void;
  let locked!: () => void;
  const holding = new Promise<void>((resolve) => {
    release = resolve;
  });
  const acquired = new Promise<void>((resolve) => {
    locked = resolve;
  });
  let first = true;
  const service = decoratedService((tx) => ({
    ...tx,
    clientRepository: {
      ...tx.clientRepository,
      lockClient: async (code, includeDeleted) => {
        const row = await tx.clientRepository.lockClient(code, includeDeleted);
        if (first) {
          first = false;
          locked();
          await holding;
        }
        return row;
      },
    },
  }));
  const one = service.selectProtocol("portal", oidc);
  await acquired;
  const two = service.selectProtocol("portal", custom);
  release();
  const results = await Promise.all([one, two]);
  expect(results.map((result) => result.changed)).toEqual([true, true]);
  const after = await facts();
  expect(after.clients[0]!.ssoConfig).toEqual(custom);
  expect(after.slots).toHaveLength(1);
  expect(results.filter((row) => row.issuedSecret)).toHaveLength(1);
  expect(after.audits).toHaveLength(2);
});

test("unknown COMMIT after actual PG commit preserves the original error without replay or invalidation", async () => {
  await seed();
  const originalError = new Error("commit acknowledgement lost");
  const invalidateClient = mock(async () => undefined);
  const service = createClientAdmin({
    clientSsoSecretPeppers: testSsoPeppers,
    clientRepository: createClientRepository(getPg().db),
    clientCache: { ...noopCache, invalidateRuntimeSnapshot: invalidateClient },
    uow: createUnitOfWork({
      db: {
        transaction: async <T>(command: (tx: DbTransaction) => Promise<T>): Promise<T> => {
          await getPg().db.transaction(command);
          throw originalError;
        },
      },
      logger,
      createTxPorts: (db, { observability }) => ({ db, observability }),
    }),
  });
  expect(await captureRejection(service.sso.selectProtocol("portal", oidc))).toBe(originalError);
  expect(invalidateClient).not.toHaveBeenCalled();
  const after = await facts();
  expect(after.clients[0]!.ssoConfig).toEqual(oidc);
  expect(after.audits).toHaveLength(1);
});

test("Custom SSO generates credentials and preserves them when the callback list changes", async () => {
  await seed();
  const candidate = system();
  await candidate.service.selectProtocol("portal", { ...oidc, clientType: OidcClientType.Public });
  await candidate.service.setEnabled("portal", true);
  expect((await candidate.service.detail("portal")).ssoSecretState.current).toBeNull();

  const { issuedSecret: credential } = await candidate.service.selectProtocol("portal", custom);
  if (!credential) throw new Error("Expected an initial credential");
  expect(credential).toEqual({
    secret: expect.stringMatching(/^[a-zA-Z0-9_-]{43}$/u),
    credentialId: expect.any(String),
    createdAt: expect.any(String),
  });
  expect((await facts()).clients[0]?.ssoEnabled).toBe(true);

  await candidate.service.selectProtocol("portal", {
    ...custom,
    callbackEndpoints: ["https://other.example/callback"],
  });
  expect((await candidate.service.detail("portal")).ssoSecretState.current).toEqual({
    credentialId: credential.credentialId,
    createdAt: credential.createdAt,
  });
});

test("candidate HTTP detail serializes server capability without sensitive storage", async () => {
  await seed();
  const candidate = system();
  await candidate.service.selectProtocol("portal", oidc);
  const read = (app: Pick<Hono, "request">) =>
    requestAdminQuery(app, "admin.clientSso.detail", { clientCode: "portal" });
  const response = await read(http(candidate));
  const body = await response.json();
  expect(response.status).toBe(200);
  expect(JSON.stringify(body)).toContain(
    '"allowedActions":{"save":true,"selectProtocol":true,"setEnabled":true,"rotateSecret":true,"revokePreviousSecret":true,"revokeAllSecrets":true}',
  );
  expect(JSON.stringify(body)).not.toContain("issuedSecret");
  const denied = await read(http(candidate, ["iam:hr"]));
  expect(denied.status).toBe(403);
});
