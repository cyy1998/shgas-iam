import { expect, mock, test } from "bun:test";
import { createAdminAuthorizationPolicy } from "@backend/directory/authorization/admin";
import { AuthzForbiddenError } from "@backend/platform/runtime/errors";
import { defineAdminApiMutationOperation } from "@backend/surfaces/admin/lib/admin-api-adapter";
import {
  authorizeAdminOperationForContext,
  createAdminAuthorizationContextHandler,
} from "@backend/surfaces/admin/middlewares/admin-authorization.context";
import { addTestAdminAuthorizationMiddleware } from "@backend/surfaces/admin/testing/admin-authorization";
import { mountAdminRpc, readAdminError, requestAdminMutation } from "@backend/surfaces/admin/testing/admin-rpc";
import { captureRejection } from "@iam/test-support/assertions";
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

test("checks raw HR input once on a cache miss and still denies disallowed fields on a cache hit", async () => {
  const scope = { rootOrganizationIds: [10], organizationIds: [10] };
  const resolveForActor = mock(async () => scope);
  const warn = mock();
  const policy = createAdminAuthorizationPolicy({
    hrAdministrationScopeResolver: { resolveForActor },
    logger: { warn },
  });
  const app = new Hono();
  addTestAdminAuthorizationMiddleware(app, ["iam:hr-admin"]);
  app.use("*", createAdminAuthorizationContextHandler(policy));
  const readData = mock(() => ({ name: "Updated" }));

  app.get("/", async (c) => {
    const operationId = "admin.user.update";
    await authorizeAdminOperationForContext(c, {
      operationId,
      operationInput: {
        username: "worker",
        get data() {
          return readData();
        },
      },
    });
    const error = await captureRejection(
      authorizeAdminOperationForContext(c, {
        operationId,
        operationInput: { username: "worker", data: { status: 1 } },
      }),
    );
    expect(error).toBeInstanceOf(AuthzForbiddenError);
    return c.body(null, 204);
  });

  expect((await app.request("/")).status).toBe(204);
  expect(readData).toHaveBeenCalledTimes(1);
  expect(resolveForActor).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({
      action: "admin.user.update",
      resourceIdentifier: "worker",
      reasonCode: "ACTION_NOT_GRANTED",
    }),
    "admin mutation authorization denied",
  );
});
