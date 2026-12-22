import { expect, mock, test } from "bun:test";
import {
  createSourceCommandTestUnitOfWork,
  unexpectedTestCall,
} from "@backend/directory/admin/__tests__/source-command-fixture";
import type { SourceUnitOfWork } from "@backend/platform/db";
import { testSsoPeppers } from "@backend/platform/db/testing/seed";
import { createUnitOfWork } from "@backend/platform/unit-of-work";
import { ClientSsoProtocol, ClientStatus } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { createClientAdmin } from "../admin-commands";
import { ClientPaginationQueryDtoSchema } from "../admin-schema";
import type { AdminClientRecord } from "../internal/admin-types";
import type { ClientRepository } from "../internal/postgres";
import { createClientRepositoryFixture } from "./client-sso-fixture";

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
  ssoEnabled: true,
  ssoConfig: {
    protocol: ClientSsoProtocol.CustomSso,
    callbackEndpoints: ["https://portal.example.com/sso/callback"],
    validRedirectUrls: ["https://portal.example.com/*"],
    subjectClaims: ["subjectIdentifier"],
  },
} satisfies AdminClientRecord;

function fixture(uow = createSourceCommandTestUnitOfWork()) {
  const updateInternalApiSecret = mock(async () => ({ ...client, clientSecret: "rotated-secret" }));
  const invalidateUpdatedClient = mock(async () => {});
  const invalidateRuntimeSnapshot = mock(async () => {});
  const invalidateClient = mock(async () => {});
  const clientRepository: ClientRepository = {
    ...createClientRepositoryFixture(),
    searchClientsPaged: async () => ({ rows: [client], total: 11 }),
    lockClient: async () => client,
    updateInternalApiSecret,
    updateSsoFields: async (_code, patch) => ({
      ...client,
      clientName: patch.clientName ?? client.clientName,
    }),
  };
  const service = createClientAdmin(
    {
      clientSsoSecretPeppers: testSsoPeppers,
      clientRepository,
      clientCache: { invalidateClient, invalidateUpdatedClient, invalidateRuntimeSnapshot },
      uow,
    },
    () => ({ clientRepository, auditService: { recordAuditLog: async () => {} } }),
  );
  return { service, updateInternalApiSecret, invalidateUpdatedClient, invalidateRuntimeSnapshot, invalidateClient };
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

test("Internal API secret rotation writes only the credential patch", async () => {
  const { service, updateInternalApiSecret, invalidateUpdatedClient } = fixture();
  const result = await service.updateClient("portal", { clientSecret: "rotated-secret", extAttributes: {} });
  expect(result).toEqual({ changed: true, result: null });
  expect(updateInternalApiSecret).toHaveBeenCalledWith("portal", { clientSecret: "rotated-secret", extAttributes: {} });
  expect(invalidateUpdatedClient).toHaveBeenCalledWith(
    expect.objectContaining({ clientCode: "portal", clientSecret: "initial-secret" }),
    expect.objectContaining({ clientCode: "portal", clientSecret: "rotated-secret" }),
  );
});

test("keeps the committed result and attempts both cache invalidations when they fail", async () => {
  const { service, invalidateRuntimeSnapshot, invalidateClient, invalidateUpdatedClient } = fixture();
  invalidateRuntimeSnapshot.mockRejectedValueOnce(new Error("Snapshot unavailable"));
  invalidateClient.mockRejectedValueOnce(new Error("Generic cache unavailable"));

  expect(await service.sso.save("portal", { clientName: "Renamed" })).toMatchObject({
    changed: true,
    result: { clientName: "Renamed" },
  });
  expect(invalidateRuntimeSnapshot).toHaveBeenCalledWith("portal");
  expect(invalidateClient).toHaveBeenCalledWith(
    expect.objectContaining({ clientCode: "portal", clientSecret: "initial-secret" }),
  );
  expect(invalidateUpdatedClient).not.toHaveBeenCalled();
});

test("preserves an unconfirmed COMMIT error without running either cache invalidation", async () => {
  const databaseFailure = new Error("commit outcome unknown");
  const { db } = await createSourceCommandTestUnitOfWork().transaction(async (tx) => tx);
  const uow: SourceUnitOfWork = createUnitOfWork({
    db: {
      async transaction(callback) {
        await callback(undefined);
        throw databaseFailure;
      },
    },
    logger: { warn: unexpectedTestCall },
    createTxPorts: () => ({ db, observability: null }),
  });
  const { service, invalidateRuntimeSnapshot, invalidateClient, invalidateUpdatedClient } = fixture(uow);
  const rejected = await captureRejection(service.updateClient("portal", { clientSecret: "rotated-secret" }));

  expect(rejected).toBe(databaseFailure);
  expect(invalidateRuntimeSnapshot).not.toHaveBeenCalled();
  expect(invalidateClient).not.toHaveBeenCalled();
  expect(invalidateUpdatedClient).not.toHaveBeenCalled();
});
