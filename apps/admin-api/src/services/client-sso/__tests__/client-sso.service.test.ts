import { expect, mock, test } from "bun:test";
import { createImmediateUnitOfWork } from "@admin-api/test/fakes";
import {
  ApiErrorCode,
  type ClientSsoConfig,
  ClientSsoProtocol,
  ClientStatus,
  OidcClientType,
  OidcScope,
} from "@iam/contracts";
import { BadRequestError } from "@iam/runtime/errors";
import { captureRejection } from "@iam/test-support/assertions";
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

test("refuses to enable an unconfigured client without writing or auditing", async () => {
  const { service, client, recordAuditLog } = fixture();
  expect(await captureRejection(service.setEnabled("portal", true))).toBeInstanceOf(BadRequestError);
  expect(client.update).not.toHaveBeenCalled();
  expect(recordAuditLog).not.toHaveBeenCalled();
});

test.each([OidcClientType.Public, OidcClientType.Confidential])(
  "projects only the credential capability when selecting an OIDC %s client",
  async (clientType) => {
    const { service, create, recordAuditLog } = fixture();
    const result = await service.selectProtocol("portal", { ...oidc, clientType });
    const requiresSecret = clientType === OidcClientType.Confidential;
    expect(create).toHaveBeenCalledTimes(Number(requiresSecret));
    expect(result).toMatchObject({ changed: true, result: { hasSsoSecret: requiresSecret, ssoEnabled: false } });
    expect(JSON.stringify([result, recordAuditLog.mock.calls])).not.toContain(credential.secret);
  },
);

test("withholds the secret and its storage diagnostics when the audit fails", async () => {
  const { service, recordAuditLog } = fixture({
    ssoSecret: credential.secret,
    ssoCredentialId: credential.id,
    ssoSecretUpdatedAt: credential.updatedAt,
  });
  recordAuditLog.mockRejectedValueOnce(new Error(credential.secret));

  const error = await captureRejection(service.readSecret("portal"));

  expect(error).toHaveProperty("code", ApiErrorCode.AdminClientSecretReadAuditFailed);
  expect(error).not.toHaveProperty("cause");
  expect(String(error)).not.toContain(credential.secret);
});
