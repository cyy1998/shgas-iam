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
import { seedRole } from "@backend/platform/db/testing/seed";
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
  expect(configured.clients[0]!.ssoSecret).not.toBe(original.ssoSecret);
  expect(configured.clients[0]!.ssoSecret).toBeString();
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
    ssoSecret: configured.clients[0]!.ssoSecret,
    ssoCredentialId: configured.clients[0]!.ssoCredentialId,
  });
  const plain = JSON.stringify([
    selected.body,
    enabled.body,
    switched.body,
    saved.body,
    after.audits,
    await candidate.service.detail("portal"),
    toClientAdminDetailDto({ ...after.clients[0], hasSsoSecret: after.clients[0]!.ssoSecret !== null }),
    toAdminClientRecord({ ...after.clients[0], hasSsoSecret: after.clients[0]!.ssoSecret !== null }),
  ]);
  expect(plain).not.toContain(configured.clients[0]!.ssoSecret!);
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
  expect(final.clients[0]).toMatchObject({
    ssoConfig: null,
    ssoEnabled: false,
    ssoSecret: configured.clients[0]!.ssoSecret,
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

test("PostgreSQL rejects invalid enabled, union and partial credential storage", async () => {
  await seed();
  for (const patch of [
    { ssoEnabled: true },
    { ssoSecret: "only-secret" },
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

function decoratedService(
  decorate: (tx: ClientSsoTransactionPorts) => ClientSsoTransactionPorts,
  generatedSecret = "new-current-secret",
) {
  return createClientAdmin(
    {
      clientRepository: createClientRepository(getPg().db),
      clientCache: noopCache,
      createCredential: () => ({
        secret: generatedSecret,
        id: "55dc321f-2be5-47e1-9873-9bf1f1651eac",
        updatedAt: "2026-09-14T00:00:00Z",
      }),
      uow: createSourceUnitOfWork(getPg().db, logger),
    },
    (tx) => decorate(bindClientAdminTransaction(tx)),
  ).sso;
}

async function secretRequest(app: ReturnType<typeof http>, operation: "readSecret" | "rotateSecret") {
  const response = await requestAdminMutation(app, `admin.clientSso.${operation}`, { clientCode: "portal" });
  return { status: response.status, text: await response.text() };
}

test("rotates only current credential and delivers plaintext only through independent audited read; HR denied", async () => {
  await seed();
  const candidate = system();
  await candidate.service.selectProtocol("portal", oidc);
  const before = await facts();
  const app = http(candidate);
  const rotated = await secretRequest(app, "rotateSecret");
  const after = await facts();
  const current = after.clients[0]!;
  expect(rotated.status).toBe(200);
  expect(current.ssoSecret).not.toBe(before.clients[0]!.ssoSecret);
  expect(current.ssoCredentialId).not.toBe(before.clients[0]!.ssoCredentialId);
  expect(current.clientSecret).toBe("internal-stable");
  expect(rotated.text).not.toContain(current.ssoSecret!);
  const invalidations = candidate.invalidateClient.mock.calls.length;
  for (const operation of ["readSecret", "rotateSecret"] as const) {
    const denied = await secretRequest(http(candidate, ["iam:hr-admin"]), operation);
    expect(denied.status).toBe(403);
    expect(denied.text).not.toContain(current.ssoSecret!);
  }
  // Discard the first successful response as if delivery was lost, then explicitly read again.
  await secretRequest(app, "readSecret");
  const response = await requestAdminMutation(app, "admin.clientSso.readSecret", { clientCode: "portal" });
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const read = await response.text();
  expect(read).toContain(current.ssoSecret!);
  expect(read).toContain(current.ssoCredentialId!);
  const final = await facts();
  expect(final.clients).toEqual(after.clients);
  expect(final.audits.filter((row) => row.action === "admin.client.sso_secret_read")).toHaveLength(2);
  expect(JSON.stringify(final.audits)).not.toContain(current.ssoSecret!);
  expect(candidate.invalidateClient.mock.calls.length).toBe(invalidations);
});

test("actual audit failure never delivers secret or its driver-error cause", async () => {
  await seed();
  await system().service.selectProtocol("portal", oidc);
  const before = await facts();
  const secret = before.clients[0]!.ssoSecret!;
  const broken = decoratedService((tx) => ({
    ...tx,
    auditService: {
      async recordAuditLog() {
        await getPg().sql`select cast(${secret} as integer)`;
      },
    },
  }));
  logger.error.mockClear();
  const denied = await secretRequest(http(createClientSsoAdapter(broken)), "readSecret");
  expect(denied.status).toBe(500);
  expect(denied.text).toContain(DirectoryErrorCode.AdminClientSecretReadAuditFailed);
  expect(denied.text).not.toContain(secret);
  expect(JSON.stringify(logger.error.mock.calls)).not.toContain(secret);
  expect(await facts()).toEqual(before);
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
  const rotate = service.rotateSecret("portal");
  await locked;
  const save = service.save("portal", { clientName: "Concurrent edit" });
  release();
  await Promise.all([rotate, save]);
  const before = await facts();
  expect(before.clients[0]).toMatchObject({
    clientName: "Concurrent edit",
    ssoSecret: "new-current-secret",
    clientSecret: "internal-stable",
  });
  const broken = decoratedService(
    (tx) => ({
      ...tx,
      auditService: {
        async recordAuditLog() {
          throw new Error("audit unavailable");
        },
      },
    }),
    "must-roll-back",
  );
  expect(await captureRejection(broken.rotateSecret("portal"))).toBeInstanceOf(Error);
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
  expect(after.clients[0]!.ssoSecret).toBe("new-current-secret");
  expect(after.audits).toHaveLength(2);
});

test("unknown COMMIT after actual PG commit preserves the original error without replay or invalidation", async () => {
  await seed();
  const originalError = new Error("commit acknowledgement lost");
  const invalidateClient = mock(async () => undefined);
  const service = createClientAdmin({
    clientRepository: createClientRepository(getPg().db),
    clientCache: { ...noopCache, invalidateRuntimeSnapshot: invalidateClient },
    createCredential: () => ({
      secret: "new-current-secret",
      id: "55dc321f-2be5-47e1-9873-9bf1f1651eac",
      updatedAt: "2026-09-14T00:00:00Z",
    }),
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
  expect(await candidate.service.readSecret("portal")).toBeNull();

  await candidate.service.selectProtocol("portal", custom);
  const credential = await candidate.service.readSecret("portal");
  expect(credential).toEqual({
    secret: expect.stringMatching(/^[a-zA-Z0-9_-]{43}$/u),
    credentialId: expect.any(String),
    updatedAt: expect.any(String),
  });
  expect((await facts()).clients[0]?.ssoEnabled).toBe(true);

  await candidate.service.selectProtocol("portal", {
    ...custom,
    callbackEndpoints: ["https://other.example/callback"],
  });
  expect(await candidate.service.readSecret("portal")).toEqual(credential);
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
    '"allowedActions":{"save":true,"selectProtocol":true,"setEnabled":true,"rotateSecret":true,"readSecret":true}',
  );
  expect(JSON.stringify(body)).not.toContain("ssoSecret");
  const denied = await read(http(candidate, ["iam:hr"]));
  expect(denied.status).toBe(403);
});
