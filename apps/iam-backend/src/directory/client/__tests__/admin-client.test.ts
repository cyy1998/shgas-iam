import { expect, mock, test } from "bun:test";
import {
  createSourceCommandTestUnitOfWork,
  unexpectedTestCall,
} from "@backend/directory/admin/__tests__/source-command-fixture";
import { ClientCodeImmutableError, ClientNotFoundError } from "@backend/directory/domain/client";
import { BadRequestError } from "@backend/platform/runtime/errors";
import { ClientSsoProtocol, ClientStatus } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { createAdminClientCommands } from "../admin-commands";
import { createAdminClientQueries } from "../admin-queries";
import { ClientPaginationQueryDtoSchema } from "../admin-schema";
import { createClientSsoTestFixture } from "./client-sso-fixture";

const client = {
  id: 1,
  clientCode: "portal",
  clientName: "Portal",
  clientSecret: "initial-secret",
  url: "https://portal.example.com",
  status: ClientStatus.Enable,
  description: null,
  isDelete: false,
  createTime: new Date("2026-01-01"),
  updateTime: new Date("2026-01-01"),
  extAttributes: {},
  hasSsoSecret: true,
  ssoSecret: "fixture-sso-secret",
  ssoEnabled: true,
  ssoConfig: {
    protocol: ClientSsoProtocol.CustomSso as const,
    callbackEndpoints: ["https://portal.example.com/sso/callback"],
    validRedirectUrls: ["https://portal.example.com/*"],
    subjectClaims: ["subjectIdentifier" as const],
  },
};

function fixture() {
  const sso = createClientSsoTestFixture();
  const updateClientByCode = mock(async () => ({ ...client, clientSecret: "rotated-secret" }));
  const invalidateUpdatedClient = mock(async () => {});
  const clientRepository = {
    getClientByCode: unexpectedTestCall,
    lockClientById: async () => client,
    searchClientsPaged: async () => ({ rows: [client], total: 11 }),
    createClient: unexpectedTestCall,
    getAnyClientByCode: unexpectedTestCall,
    findAnyClientIdByCode: unexpectedTestCall,
    lockClientByCode: async () => client,
    updateClientByCode,
  };
  const service = {
    ...createAdminClientQueries(clientRepository),
    ...createAdminClientCommands(
      {
        clientRepository,
        invalidateClient: unexpectedTestCall,
        invalidateUpdatedClient,
        invalidateRuntimeSnapshot: async () => {},
        saveClientDetails: sso.service.save,
        deleteClient: unexpectedTestCall,
        uow: createSourceCommandTestUnitOfWork(),
      },
      () => ({ clientRepository, auditService: { recordAuditLog: async () => {} } }),
    ),
  };
  return { service, sso, updateClientByCode, invalidateUpdatedClient };
}

test("paginates Client search by total and omits the SSO secret", async () => {
  const { service } = fixture();
  const page = await service.searchClientsForAdmin(
    ClientPaginationQueryDtoSchema.parse({
      conditions: { fuzzyConditions: {}, exactConditions: {} },
      pageNum: 2,
      pageSize: 10,
    }),
  );
  expect(page).toMatchObject({
    result: [{ clientCode: "portal", hasSsoSecret: true }],
    total: 11,
    pageNum: 2,
    pages: 2,
  });
  expect(page.result[0]).not.toHaveProperty("ssoSecret");
});

test("legacy Internal API secret rotation writes only the credential patch", async () => {
  const { service, updateClientByCode, invalidateUpdatedClient } = fixture();
  expect(
    await service.updateClientById({
      id: 1,
      clientCode: "portal",
      clientSecret: "rotated-secret",
      extAttributes: {},
    }),
  ).toEqual({ changed: true, result: null });
  expect(updateClientByCode).toHaveBeenCalledWith("portal", { clientSecret: "rotated-secret", extAttributes: {} });
  expect(invalidateUpdatedClient).toHaveBeenCalledWith(
    expect.objectContaining({ clientCode: "portal", clientSecret: "initial-secret" }),
    expect.objectContaining({ clientCode: "portal", clientSecret: "rotated-secret" }),
  );
});

test.each([
  { exists: false, clientCode: "renamed", errorType: ClientNotFoundError },
  { exists: true, clientCode: "renamed", errorType: ClientCodeImmutableError },
  { exists: true, clientCode: "portal", errorType: BadRequestError },
])(
  "prioritizes Client existence and code immutability before an empty ID update ($errorType.name)",
  async ({ exists, clientCode, errorType }) => {
    const { service, sso } = fixture();
    if (!exists) sso.client.lock.mockResolvedValueOnce(null);

    const error = await captureRejection(service.updateClientById({ id: 1, clientCode }));
    expect(error).toBeInstanceOf(errorType);
    expect(sso.client.update).not.toHaveBeenCalled();
    expect(sso.recordAuditLog).not.toHaveBeenCalled();
  },
);
