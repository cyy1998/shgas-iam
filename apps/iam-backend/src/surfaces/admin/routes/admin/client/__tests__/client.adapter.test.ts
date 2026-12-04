import { expect, mock, test } from "bun:test";
import { ClientCodeExistsError, ClientCodeImmutableError, ClientNotFoundError } from "@backend/directory/domain/client";
import { createErrorHandler } from "@backend/platform/http/middlewares/error-handler";
import { BadRequestError } from "@backend/platform/runtime/errors";
import { AdminMutationCommittedError } from "@backend/surfaces/admin/services/admin-mutation/admin-mutation";
import { mountAdminRpc, requestAdminMutation } from "@backend/surfaces/admin/testing/admin-rpc";
import { unexpectedTestCall } from "@backend/surfaces/admin/testing/fakes";
import { ClientStatus } from "@iam/contracts-core";
import { Hono } from "hono";
import { addTestAdminAuthorizationMiddleware } from "../../../../testing/admin-authorization";
import { createClientAdapter } from "../client.adapter";

function fixture(update = async () => ({ changed: false, result: null })) {
  const updateClient = mock(update);
  const updateClientStatus = mock(update);
  const createClient = mock(unexpectedTestCall);
  const adapter = createClientAdapter({
    clientService: {
      createClient,
      updateClient,
      deleteClient: unexpectedTestCall,
      getClientDetailByCode: unexpectedTestCall,
      searchClientsForAdmin: unexpectedTestCall,
      updateClientStatus,
    },
  });
  const app = new Hono();
  addTestAdminAuthorizationMiddleware(app);
  app.onError(createErrorHandler({ error: () => {}, warn: () => {}, info: () => {} }));
  mountAdminRpc(app, { client: adapter.clientAdminRouter });
  async function request(procedure: string, input: object) {
    const response = await requestAdminMutation(app, `admin.client.${procedure}`, input);
    return { status: response.status, body: await response.json() };
  }
  return { request, createClient, updateClient, updateClientStatus };
}

test.each([true, false])("Client update preserves changed=%s and audit context", async (changed) => {
  const outcome = { changed, result: null };
  const { request, updateClient } = fixture(async () => outcome);
  const data = { clientName: "Portal" };
  expect(await request("update", { clientCode: "portal", data })).toEqual({
    status: 200,
    body: { result: { data: outcome } },
  });
  expect(updateClient).toHaveBeenCalledWith("portal", data, expect.objectContaining({ actorUserId: 1 }));
});

test("maps Client profile and status updates", async () => {
  const { request, updateClient, updateClientStatus } = fixture();
  const update = await request("update", { clientCode: "portal", data: { clientName: "Portal" } });
  const status = await request("updateStatus", { clientCode: "portal", status: ClientStatus.Enable });
  for (const response of [update, status]) {
    expect(response).toEqual({
      status: 200,
      body: { result: { data: { changed: false, result: null } } },
    });
  }
  expect(updateClient).toHaveBeenCalledWith("portal", { clientName: "Portal" }, expect.anything());
  expect(updateClientStatus).toHaveBeenCalledWith("portal", ClientStatus.Enable, expect.anything());
});

test.each([
  [new BadRequestError("至少提交一个客户端更新字段"), 400, "BAD_REQUEST"],
  [new ClientNotFoundError(), 404, "NOT_FOUND"],
  [new ClientCodeExistsError(), 409, "CONFLICT"],
  [new ClientCodeImmutableError(), 400, "BAD_REQUEST"],
  [new AdminMutationCommittedError(), 500, "INTERNAL_SERVER_ERROR"],
] as const)("preserves Client mutation error %s over tRPC", async (error, status, code) => {
  const { request } = fixture(async () => {
    throw error;
  });
  const trpc = await request("update", { clientCode: "portal", data: {} });
  expect(trpc).toMatchObject({
    status,
    body: { error: { data: { code, httpStatus: status, serviceCode: error.code } } },
  });
});

const createInput = {
  clientCode: "portal",
  clientName: "Portal",
  clientSecret: "fixture-secret",
  status: ClientStatus.Enable,
};

test.each(["oidcConfigVersion", "customSsoSecretHash", "isDelete", "createTime", "futureStorageField"])(
  "rejects %s before any Client base mutation",
  async (field) => {
    const { request, createClient, updateClient } = fixture();
    expect((await request("create", { ...createInput, [field]: 1 })).status).toBe(400);
    expect(createClient).not.toHaveBeenCalled();
    expect((await request("update", { clientCode: "portal", data: { [field]: 1 } })).status).toBe(400);
    expect(updateClient).not.toHaveBeenCalled();
  },
);
