import { mock } from "bun:test";
import {
  createSourceCommandTestUnitOfWork,
  unexpectedTestCall,
} from "@backend/directory/admin/__tests__/source-command-fixture";
import { testSsoPeppers } from "@backend/platform/db/testing/seed";
import { type ClientSsoConfig, ClientSsoProtocol, ClientStatus, OidcClientType, OidcScope } from "@iam/contracts-core";
import { createClientAdmin } from "../admin-commands";
import type { AdminClientRecord } from "../internal/admin-types";
import type { ClientRepository } from "../internal/postgres";

export function createClientRepositoryFixture(): ClientRepository {
  return {
    createClient: unexpectedTestCall,
    getClientByCode: unexpectedTestCall,
    getSsoDetail: unexpectedTestCall,
    listActiveSsoSlots: unexpectedTestCall,
    insertSsoSecret: unexpectedTestCall,
    demoteSsoSecret: unexpectedTestCall,
    revokeSsoSecrets: unexpectedTestCall,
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
export function createClientSsoTestFixture(fields: Partial<AdminClientRecord> = {}) {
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
    hasSsoSecret: false,
    ...fields,
  };
  const lockClient = mock(async (): Promise<AdminClientRecord | null> => record);
  const clientRepository = {
    ...createClientRepositoryFixture(),
    lockClient,
    listActiveSsoSlots: async () => [],
    insertSsoSecret: async () => {},
    updateSsoFields: async () => record,
  };
  const recordAuditLog = mock(async () => {});
  const { sso: service } = createClientAdmin(
    {
      clientSsoSecretPeppers: testSsoPeppers,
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
