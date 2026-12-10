import { expect, mock, test } from "bun:test";
import { createAdminAuthorizationPolicy } from "@backend/directory/authorization/admin";
import { AuthzForbiddenError } from "@backend/platform/runtime/errors";
import { defineAdminApiMutationOperation } from "@backend/surfaces/admin/lib/admin-api-adapter";
import {
  authorizeAdminOperationForContext,
  createAdminAuthorizationContextHandler,
  resolveAdminCapabilitySummaryForContext,
  resolveAdminOrganizationAuthorizationForContext,
} from "@backend/surfaces/admin/middlewares/admin-authorization.context";
import { addTestAdminAuthorizationMiddleware } from "@backend/surfaces/admin/testing/admin-authorization";
import { mountAdminRpc, readAdminError, requestAdminMutation } from "@backend/surfaces/admin/testing/admin-rpc";
import { captureRejection } from "@iam/test-support/assertions";
import { Hono } from "hono";
import { z } from "zod";

test("shares an in-flight HR scope across organization authorization and capability summary per request", async () => {
  const scope = { rootOrganizationIds: [10], organizationIds: [10, 11] };
  const activeEmploymentRoles = [
    { organizationId: 11, roles: [{ roleCode: "iam:hr-admin", clientCode: "iam-admin" }] },
  ];
  const resolveForActor = mock(async () => scope);
  const policy = createAdminAuthorizationPolicy({
    hrAdministrationScopeResolver: { resolveForActor },
    logger: { warn: mock() },
  });
  const app = new Hono<{
    Variables: { userDetailDto: { roles: string[]; activeEmploymentRoles: typeof activeEmploymentRoles } };
  }>();
  addTestAdminAuthorizationMiddleware(app, ["iam:hr-admin"]);
  app.use("*", createAdminAuthorizationContextHandler(policy));
  app.get("/", async (c) => {
    c.set("userDetailDto", { roles: ["iam:hr-admin"], activeEmploymentRoles });
    const [authorization, summary] = await Promise.all([
      resolveAdminOrganizationAuthorizationForContext(c, "admin.organization.detail"),
      resolveAdminCapabilitySummaryForContext(c),
    ]);
    return c.json({ organizationIds: authorization.organizationIds, modules: summary.visibleModules });
  });

  const first = await app.request("/");
  expect(first.status).toBe(200);
  expect(await first.json()).toEqual({
    organizationIds: [10, 11],
    modules: ["user", "organization", "organizationResponsibility", "position", "employment"],
  });
  expect(resolveForActor).toHaveBeenCalledTimes(1);
  expect(resolveForActor).toHaveBeenCalledWith(1, { preloadedEmployments: activeEmploymentRoles });

  resolveForActor.mockResolvedValue({ rootOrganizationIds: [10], organizationIds: [10] });
  const second = await app.request("/");
  expect(second.status).toBe(200);
  expect(await second.json()).toMatchObject({ organizationIds: [10] });
  expect(resolveForActor).toHaveBeenCalledTimes(2);
});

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
