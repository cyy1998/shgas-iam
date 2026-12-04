import { expect, mock, test } from "bun:test";
import { AdminMutationCommittedError } from "@admin-api/services/admin-mutation/admin-mutation";
import { unexpectedTestCall } from "@admin-api/test/fakes";
import { createErrorHandler } from "@iam/api-core/middlewares";
import { ClientStatus } from "@iam/contracts-core";
import { ClientCodeExistsError, ClientCodeImmutableError, ClientNotFoundError } from "@iam/domain/client";
import { BadRequestError } from "@iam/runtime/errors";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { Hono } from "hono";
import { addTestAdminAuthorizationMiddleware } from "../../../../testing/admin-authorization";
import { createClientAdapter } from "../client.adapter";
import { createClientRoute } from "../client.index";

function fixture(update = async () => ({ changed: false, result: null })) {
  const updateClientById = mock(update);
  const updateClient = mock(update);
  const updateClientStatus = mock(update);
  const createClient = mock(unexpectedTestCall);
  const adapter = createClientAdapter({
    clientService: {
      createClient,
      updateClient,
      updateClientById,
      deleteClient: unexpectedTestCall,
      getClientDetailByCode: unexpectedTestCall,
      searchClientsForAdmin: unexpectedTestCall,
      updateClientStatus,
    },
  });
  const app = new Hono();
  addTestAdminAuthorizationMiddleware(app);
  app.onError(createErrorHandler({ error: () => {}, warn: () => {}, info: () => {} }));
  app.route("/admin", createClientRoute(adapter));
  app.all("/trpc/*", (c) =>
    fetchRequestHandler({
      endpoint: "/trpc",
      req: c.req.raw,
      router: adapter.clientAdminRouter,
      createContext: () => ({ hono: c }),
    }),
  );

  async function request(method: string, path: string, input: object) {
    const response = await app.request(path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    return { status: response.status, body: await response.json() };
  }
  return { request, createClient, updateClient, updateClientById, updateClientStatus };
}

const legacyUpdate = { id: 1, clientCode: "portal", clientName: "Portal" };

test.each([true, false])(
  "legacy Client update preserves changed=%s and forwards identity and audit context",
  async (changed) => {
    const outcome = { changed, result: null };
    const { request, updateClientById } = fixture(async () => outcome);
    expect(await request("POST", "/admin/clients/update", legacyUpdate)).toEqual({
      status: 200,
      body: { code: 200, data: outcome, message: "success" },
    });
    expect(updateClientById).toHaveBeenCalledWith(legacyUpdate, expect.objectContaining({ actorUserId: 1 }));
  },
);

test("maps Client path and body for profile and status updates", async () => {
  const { request, updateClient, updateClientStatus } = fixture();
  const update = await request("PUT", "/admin/clients/portal", { clientName: "Portal" });
  const status = await request("PATCH", "/admin/clients/portal/status", { status: ClientStatus.Enable });
  for (const response of [update, status]) {
    expect(response).toEqual({
      status: 200,
      body: { code: 200, data: { changed: false, result: null }, message: "success" },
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
] as const)("preserves Client mutation error %s across REST and tRPC", async (error, status, code) => {
  const { request } = fixture(async () => {
    throw error;
  });
  const legacy = await request("POST", "/admin/clients/update", { id: 1, clientCode: "portal" });
  expect(legacy).toMatchObject({ status, body: { code: error.code, data: null } });
  const trpc = await request("POST", "/trpc/update", { clientCode: "portal", data: {} });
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
    const { request, createClient, updateClientById } = fixture();
    expect((await request("POST", "/admin/clients", { ...createInput, [field]: 1 })).status).toBe(422);
    expect((await request("POST", "/admin/clients/update", { ...legacyUpdate, [field]: 1 })).status).toBe(422);
    expect((await request("POST", "/trpc/create", { ...createInput, [field]: 1 })).status).toBe(400);
    expect(createClient).not.toHaveBeenCalled();
    expect(updateClientById).not.toHaveBeenCalled();
  },
);
