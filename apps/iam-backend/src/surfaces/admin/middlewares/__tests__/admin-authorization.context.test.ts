import { expect, mock, test } from "bun:test";
import { defineAdminApiMutationOperation } from "@backend/surfaces/admin/lib/admin-api-adapter";
import { addTestAdminAuthorizationMiddleware } from "@backend/surfaces/admin/testing/admin-authorization";
import { mountAdminRpc, readAdminError, requestAdminMutation } from "@backend/surfaces/admin/testing/admin-rpc";
import { Hono } from "hono";
import { z } from "zod";

test("Admin tRPC fails closed without an authorization context", async () => {
  const handler = mock(() => true);
  const operation = defineAdminApiMutationOperation({
    operationId: "admin.user.delete",
    input: z.object({ username: z.string() }),
    handler,
  });
  const app = new Hono();
  mountAdminRpc(app, { user: { delete: operation.toTRPC() } });
  const response = await requestAdminMutation(app, "admin.user.delete", { username: "worker" });
  expect(response.status).toBe(403);
  expect(await readAdminError(response)).toMatchObject({ code: "FORBIDDEN" });
  expect(handler).not.toHaveBeenCalled();
});

test("an authenticated request for an unknown Admin tRPC procedure returns 404", async () => {
  const app = new Hono();
  addTestAdminAuthorizationMiddleware(app);
  mountAdminRpc(app, {});
  const response = await requestAdminMutation(app, "admin.unclassified", {});
  expect(response.status).toBe(404);
  expect(await readAdminError(response)).toMatchObject({ code: "NOT_FOUND" });
});
