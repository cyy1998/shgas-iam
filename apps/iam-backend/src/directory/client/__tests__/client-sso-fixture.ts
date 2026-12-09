import { mock } from "bun:test";
import { createSourceCommandTestUnitOfWork } from "@backend/directory/admin/__tests__/source-command-fixture";
import { type ClientSsoConfig, ClientSsoProtocol, ClientStatus, OidcClientType, OidcScope } from "@iam/contracts-core";
import type { ClientSsoRecord, ClientSsoStorageUpdate } from "../internal/sso-types";
import { createClientSsoService } from "../sso-admin";

export const oidc = {
  protocol: ClientSsoProtocol.Oidc,
  clientType: OidcClientType.Confidential,
  redirectUris: ["https://portal.example/callback"],
  postLogoutRedirectUris: [],
  allowedScopes: [OidcScope.OpenId],
} satisfies ClientSsoConfig;
export const credential = {
  secret: "fixture-secret",
  id: "00000000-0000-4000-8000-000000000001",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

export function createClientSsoTestFixture(initial: Partial<ClientSsoRecord> = {}) {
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
    lock: mock(async (): Promise<ClientSsoRecord | null> => record),
    getDeletionBlockers: async () => ({ hasOpenDelegations: false, hasUndeletedRoles: false }),
    softDelete: async () => ({ id: record.id }),
    update: mock(async (_code: string, patch: ClientSsoStorageUpdate) => ({ ...record, ...patch })),
  };
  const recordAuditLog = mock(async () => {});
  const create = mock(() => credential);
  const service = createClientSsoService(
    {
      client,
      createCredential: create,
      invalidateRuntimeSnapshot: async () => {},
      uow: createSourceCommandTestUnitOfWork(),
    },
    () => ({ client, audit: { recordAuditLog } }),
  );
  return { service, client, create, recordAuditLog };
}
