import { expect, mock, test } from "bun:test";
import { createAdminApiRouteComposition } from "@admin-api/composition/routes";
import type { AdminApiRestContext } from "@admin-api/lib/admin-api-adapter";
import { defineAdminApiOperation } from "@admin-api/lib/admin-api-adapter";
import { router } from "@admin-api/lib/trpc";
import { createAdminRestAuthorizationHandler } from "@admin-api/services/admin-authorization/admin-authorization.context";
import { createAdminAuthorizationPolicy } from "@admin-api/services/admin-authorization/admin-authorization.policy";
import type { AdminBindings, AdminRouteHandler } from "@admin-api/types/lib";
import type { RouteHandler } from "@hono/zod-openapi";
import { createRoute } from "@hono/zod-openapi";
import { createRouter } from "@iam/api-core/core/create-router";
import jsonContent from "@iam/api-core/core/openapi/helpers/json-content";
import createSuccessResponseSchema from "@iam/api-core/core/openapi/schemas/create-success-schema";
import type { ApiEnvelope } from "@iam/contracts-core/http";
import { NOT_FOUND, OK } from "@iam/contracts-core/http";
import { CustomError } from "@iam/runtime/errors";
import { captureRejection } from "@iam/test-support/assertions";
import { TRPCError } from "@trpc/server";
import { Hono } from "hono";
import { z } from "zod";

type IsAny<T> = 0 extends 1 & T ? true : false;
type IsEqual<TActual, TExpected> =
  (<T>() => T extends TActual ? 1 : 2) extends <T>() => T extends TExpected ? 1 : 2 ? true : false;
type Assert<T extends true> = T;
type AssertFalse<T extends false> = T;

const typedObjectOutputRoute = createRoute({
  method: "get",
  path: "/typed-object-output",
  responses: {
    [OK]: jsonContent(createSuccessResponseSchema(z.object({ id: z.string() })), "ok"),
  },
});

const typedStringOutputRoute = createRoute({
  method: "get",
  path: "/typed-string-output",
  responses: {
    [OK]: jsonContent(createSuccessResponseSchema(z.string()), "ok"),
  },
});

type ObjectOutputRouteHandler = RouteHandler<typeof typedObjectOutputRoute>;
type StringOutputRouteHandler = RouteHandler<typeof typedStringOutputRoute>;

const typedObjectOutputOperation = defineAdminApiOperation({
  type: "query",
  operationId: "admin.user.search",
  input: z.object({}),
  restInput: () => ({}),
  handler: async (): Promise<{ id: string }> => ({ id: "u-1" }),
});

const generatedObjectOutputHandler = typedObjectOutputOperation.toHandler();
type GeneratedEnvelope = Awaited<ReturnType<typeof generatedObjectOutputHandler>>["_data"];
typedObjectOutputOperation.toHandler<ObjectOutputRouteHandler>();
// @ts-expect-error operation output object is not assignable to a string success response schema
typedObjectOutputOperation.toHandler<StringOutputRouteHandler>();

type _GeneratedHandlerReturnIsNotAny = AssertFalse<IsAny<Awaited<ReturnType<typeof generatedObjectOutputHandler>>>>;
type _GeneratedHandlerEnvelopeCode = Assert<IsEqual<GeneratedEnvelope["code"], 200>>;
type _GeneratedHandlerEnvelopeData = Assert<IsEqual<GeneratedEnvelope["data"], { id: string }>>;
type _GeneratedHandlerEnvelopeAssignable = Assert<
  GeneratedEnvelope extends ApiEnvelope<{ id: string }, 200> ? true : false
>;

function createProductionRestOperationSurface() {
  return createAdminApiRouteComposition({
    auditService: {},
    runtime: { random: {} },
    services: {
      client: {},
      clientSso: { service: {} },
      employment: {},
      organization: {},
      organizationResponsibility: {},
      position: {},
      role: {},
      sessionManagement: {},
      user: {},
    },
    useCases: {
      employment: {
        changeEmploymentAvailability: {},
        createEmployment: {},
        endEmployment: {},
        managePrimaryEmployment: {},
        resignUser: {},
        transferEmployment: {},
      },
      organizationResponsibility: {
        createAssignment: {},
        manageAssignmentLifecycle: {},
      },
    },
  } as never).restOperationSurface;
}

const usernameInput = z.object({ username: z.string() });
const userCreateRoute = createRoute({
  method: "post",
  path: "/users",
  request: { body: jsonContent(usernameInput, "input") },
  responses: { [OK]: jsonContent(createSuccessResponseSchema(z.boolean()), "ok") },
});

function fixture(roles: string[] = ["iam:user"]) {
  const warn = mock();
  const policy = createAdminAuthorizationPolicy({
    hrAdministrationScopeResolver: { resolveForActor: async () => null },
    logger: { warn },
  });
  const variables = {
    adminAuthorizationPolicy: policy,
    userId: 7,
    username: "operator",
    userDetailDto: { roles },
    tierBasePath: "/admin",
  };
  const handler = mock(async () => true);
  const context = (input: unknown) =>
    ({
      get: (key: keyof typeof variables) => variables[key],
      req: { valid: () => input },
    }) as unknown as AdminApiRestContext;
  return { warn, variables, context, handler };
}

function deeplyNestedObject() {
  let input: Record<string, unknown> = {};
  for (let index = 0; index < 20_000; index++) input = { nested: input };
  return input;
}

const wideInput = Object.fromEntries([
  ...Array.from({ length: 10_000 }, (_, index) => [`entry${index}`, {}]),
  ["last", { username: "hidden" }],
]);
const longUsername = "x".repeat(100_000);

test.each([
  { name: "direct username", input: { username: "zhangsan" }, identifier: "zhangsan" },
  {
    name: "REST-shaped tRPC data",
    input: { operationInputSource: "rest-request", params: { username: "misplaced" } },
    identifier: "collection",
  },
  { name: "nested input", input: deeplyNestedObject(), identifier: "collection" },
  { name: "wide input", input: wideInput, identifier: "collection" },
  { name: "long username", input: { username: longUsername }, identifier: `${"x".repeat(125)}...` },
])("denies $name before validation and records a bounded identifier", async ({ input, identifier }) => {
  const { warn, context, handler } = fixture();
  const operation = defineAdminApiOperation({
    type: "mutation",
    operationId: "admin.user.delete",
    input: usernameInput,
    restInput: (c) => c.req.valid("param") as { username: string },
    handler,
  });
  const caller = router({ remove: operation.toTRPC() }).createCaller({ hono: context(input) });
  expect(await captureRejection(operation.toHandler()(context(input)))).toMatchObject({ httpStatus: 403 });
  expect(await captureRejection(caller.remove(input as never))).toMatchObject({ code: "FORBIDDEN" });
  expect(handler).not.toHaveBeenCalled();
  expect(warn.mock.calls).toEqual(
    Array.from({ length: 2 }, () => [
      expect.objectContaining({
        action: "admin.user.delete",
        resourceType: "user",
        resourceIdentifier: identifier,
      }),
      "admin mutation authorization denied",
    ]),
  );
});

function mountedFixture() {
  const { warn, variables, handler } = fixture();
  const operation = defineAdminApiOperation({
    type: "mutation",
    operationId: "admin.user.create",
    input: usernameInput,
    restInput: (c) => c.req.valid("json") as { username: string },
    handler,
  });
  const route = createRouter<AdminBindings>().openapi(
    userCreateRoute,
    operation.toHandler<AdminRouteHandler<typeof userCreateRoute>>(),
  );
  const app = new Hono<{ Variables: typeof variables }>();
  app.use("/admin/*", async (c, next) => {
    c.set("adminAuthorizationPolicy", variables.adminAuthorizationPolicy);
    c.set("tierBasePath", variables.tierBasePath);
    c.set("userId", variables.userId);
    c.set("username", variables.username);
    c.set("userDetailDto", variables.userDetailDto);
    await next();
  });
  app.use("/admin/*", createAdminRestAuthorizationHandler(createProductionRestOperationSurface()));
  app.route("/admin", route);
  app.get("/admin/users/:username", async (c) => c.json(await handler()));
  app.delete("/admin/users/:username", async (c) => c.json(await handler()));
  app.onError((error, c) => c.text(error.message, ("httpStatus" in error ? error.httpStatus : 500) as never));
  return { app, handler, warn };
}

test.each([
  {
    name: "nested body",
    path: "/admin/users",
    body: `${'{"nested":'.repeat(20_000)}{}${"}".repeat(20_000)}`,
    identifier: "collection",
  },
  { name: "wide body", path: "/admin/users", body: JSON.stringify(wideInput), identifier: "collection" },
  {
    name: "misplaced identifier",
    path: "/admin/users?username=query-user",
    body: JSON.stringify({ extra: { username: "nested-user" } }),
    identifier: "collection",
  },
  { name: "body identifier", path: "/admin/users", body: '{"username":"body-user"}', identifier: "body-user" },
  {
    name: "path identifier",
    method: "DELETE",
    path: "/admin/users/path-user",
    body: '{"username":"body-user"}',
    identifier: "path-user",
  },
  { name: "implicit HEAD", method: "HEAD", path: "/admin/users/path-user", identifier: "path-user" },
])("denies mounted $name before the route handles the request", async ({ path, method = "POST", body, identifier }) => {
  const { app, handler, warn } = mountedFixture();
  const response = await app.request(path, {
    method,
    body,
    headers: { "content-type": "application/json" },
  });
  expect(response.status).toBe(403);
  expect(handler).not.toHaveBeenCalled();
  if (method !== "HEAD") {
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        action: method === "DELETE" ? "admin.user.delete" : "admin.user.create",
        resourceIdentifier: identifier,
        resourceType: "user",
      }),
      "admin mutation authorization denied",
    );
  }
});

test("tRPC maps CustomError to the public error", async () => {
  const { context } = fixture(["iam:admin"]);
  const operation = defineAdminApiOperation({
    type: "query",
    operationId: "admin.user.detail",
    input: usernameInput,
    restInput: (c) => c.req.valid("param") as { username: string },
    handler: async () => {
      throw new CustomError("missing", { httpStatus: NOT_FOUND });
    },
  });
  const caller = router({ detail: operation.toTRPC() }).createCaller({ hono: context({}) });
  const failure = await captureRejection(caller.detail({ username: "missing" }));
  expect(failure).toBeInstanceOf(TRPCError);
  expect(failure).toMatchObject({ code: "NOT_FOUND", message: "missing" });
});
