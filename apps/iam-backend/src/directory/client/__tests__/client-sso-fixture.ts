import { mock } from "bun:test";
import {
  createSourceCommandTestUnitOfWork,
  unexpectedTestCall,
} from "@backend/directory/admin/__tests__/source-command-fixture";
import { type ClientSsoConfig, ClientSsoProtocol, ClientStatus, OidcClientType, OidcScope } from "@iam/contracts-core";
import { createClientAdmin } from "../admin-commands";
import type { AdminClientRecord } from "../internal/admin-types";
import type { ClientRepository } from "../internal/postgres";

export function createClientRepositoryFixture(): ClientRepository {
  return {
    createClient: unexpectedTestCall,
    getClientByCode: unexpectedTestCall,
    getSsoDetail: unexpectedTestCall,
    getSsoCredential: unexpectedTestCall,
    getAdmission: unexpectedTestCall,
    findSubjectIdentifier: unexpectedTestCall,
    findAnyClientIdByCode: unexpectedTestCall,
    searchClientsPaged: unexpectedTestCall,
    lockClient: unexpectedTestCall,
    lockClientAdmission: unexpectedTestCall,
    updateInternalApiSecret: unexpectedTestCall,
    updateSsoFields: unexpectedTestCall,
    updateAdmission: unexpectedTestCall,
    getDeletionBlockers: unexpectedTestCall,
    softDelete: unexpectedTestCall,
  };
}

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

type SsoCredential = NonNullable<Awaited<ReturnType<ClientRepository["getSsoCredential"]>>>;

export function createClientSsoTestFixture(initial: Partial<AdminClientRecord & SsoCredential> = {}) {
  const { ssoSecret = null, ssoCredentialId = null, ssoSecretUpdatedAt = null, ...fields } = initial;
  const record: AdminClientRecord = {
    id: 1,
    clientCode: "portal",
    clientName: "Portal",
    clientSecret: "internal-only",
    status: ClientStatus.Enable,
    isDelete: false,
    url: null,
    description: null,
    createTime: new Date(0),
    updateTime: new Date(0),
    extAttributes: {},
    ssoEnabled: false,
    ssoConfig: null,
    hasSsoSecret: ssoSecret !== null,
    ...fields,
  };
  const lockClient = mock(async (): Promise<AdminClientRecord | null> => record);
  const clientRepository = {
    ...createClientRepositoryFixture(),
    lockClient,
    getSsoCredential: async () => ({
      id: record.id,
      clientCode: record.clientCode,
      clientName: record.clientName,
      ssoSecret,
      ssoCredentialId,
      ssoSecretUpdatedAt,
    }),
  };
  const recordAuditLog = mock(async () => {});
  const { sso: service } = createClientAdmin(
    {
      clientRepository,
      clientCache: {
        invalidateRuntimeSnapshot: async () => {},
        invalidateClient: async () => {},
        invalidateUpdatedClient: unexpectedTestCall,
      },
      uow: createSourceCommandTestUnitOfWork(),
    },
    () => ({ clientRepository, auditService: { recordAuditLog } }),
  );
  return { service, lockClient, recordAuditLog };
}
