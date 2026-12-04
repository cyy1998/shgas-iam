import { expect, mock, test } from "bun:test";
import { createClientSsoAdapter } from "@backend/surfaces/admin/routes/admin/client-sso/client-sso.adapter";
import { addTestAdminAuthorizationMiddleware } from "@backend/surfaces/admin/testing/admin-authorization";
import { mountAdminRpc, requestAdminMutation } from "@backend/surfaces/admin/testing/admin-rpc";
import { createImmediateUnitOfWork } from "@backend/surfaces/admin/testing/fakes";
import {
  ClientSsoCallbackType,
  type ClientSsoConfig,
  ClientSsoProtocol,
  ClientStatus,
  OidcClientType,
  OidcScope,
} from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { captureRejection } from "@iam/test-support/assertions";
import { Hono } from "hono";
import { createClientSsoService } from "../client-sso.service";
import type { ClientSsoRecord, ClientSsoStorageUpdate } from "../client-sso.type";

const oidc = {
  protocol: ClientSsoProtocol.Oidc,
  clientType: OidcClientType.Confidential,
  redirectUris: ["https://portal.example/callback"],
  postLogoutRedirectUris: [],
  allowedScopes: [OidcScope.OpenId],
} satisfies ClientSsoConfig;
const credential = {
  secret: "fixture-secret",
  id: "00000000-0000-4000-8000-000000000001",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

function fixture(initial: Partial<ClientSsoRecord> = {}) {
  const record: ClientSsoRecord = {
    id: 1,
    clientCode: "portal",
    clientName: "Portal",
    status: ClientStatus.Enable,
    isDelete: false,
    url: null,
    description: null,
    ssoEnabled: false,
    ssoConfig: null,
    ssoSecret: null,
    ssoCredentialId: null,
    ssoSecretUpdatedAt: null,
    ...initial,
  };
  const client = {
    get: async () => record,
    getDetail: async () => null,
    lock: mock(async () => record),
    hasOpenDelegations: async () => false,
    hasUndeletedRoles: async () => false,
    update: mock(async (_code: string, patch: ClientSsoStorageUpdate) => ({ ...record, ...patch })),
  };
  const recordAuditLog = mock(async () => {});
  const create = mock(() => credential);
  const service = createClientSsoService({
    client,
    credentials: { create },
    invalidation: { invalidateClient: async () => {} },
    logger: { error() {} },
    uow: createImmediateUnitOfWork({ client, audit: { recordAuditLog } }),
  });
  return { service, client, create, recordAuditLog };
}

test("rejects mixed protocol fields and invalid redirect schemes before reaching storage", () => {
  const { service, client } = fixture();
  const mixed = { ...oidc, callbackEndpoint: "https://portal.example/custom" };
  expect(() => service.selectProtocol("portal", mixed)).toThrow();
  expect(() => service.selectProtocol("portal", { ...oidc, redirectUris: ["javascript:alert(1)"] })).toThrow();
  expect(client.lock).not.toHaveBeenCalled();
});

test("withholds the secret and its storage diagnostics when the audit fails", async () => {
  const { service, recordAuditLog } = fixture({
    ssoSecret: credential.secret,
    ssoCredentialId: credential.id,
    ssoSecretUpdatedAt: credential.updatedAt,
  });
  recordAuditLog.mockRejectedValueOnce(new Error(credential.secret));

  const error = await captureRejection(service.readSecret("portal"));

  expect(error).toHaveProperty("code", DirectoryErrorCode.AdminClientSecretReadAuditFailed);
  expect(error).not.toHaveProperty("cause");
  expect(String(error)).not.toContain(credential.secret);
});

test.each([
  ["protocol", { config: { ...oidc, mode: "gateway" } }],
  [
    "protocol",
    {
      config: {
        protocol: ClientSsoProtocol.CustomSso,
        callbackType: ClientSsoCallbackType.Business,
        callbackEndpoint: "https://portal.example/custom",
        validRedirectUrls: ["https://portal.example/*"],
        subjectClaims: ["subjectIdentifier"],
        logoutEndpoint: "https://portal.example/logout",
      },
    },
  ],
  ["protocol", { config: oidc, ssoSecret: "forbidden-input" }],
  ["save", { ssoSecret: "forbidden-input", clientSecret: "forbidden-input" }],
] as const)("rejects mixed protocol or secret input through tRPC %s before storage", async (operation, data) => {
  const { service, client } = fixture();
  const app = new Hono();
  addTestAdminAuthorizationMiddleware(app);
  mountAdminRpc(app, { clientSso: createClientSsoAdapter(service).trpc });
  const procedure = operation === "protocol" ? "admin.clientSso.selectProtocol" : "admin.clientSso.save";
  const response = await requestAdminMutation(app, procedure, { clientCode: "portal", data });
  expect(response.status).toBe(400);
  expect(client.lock).not.toHaveBeenCalled();
});
