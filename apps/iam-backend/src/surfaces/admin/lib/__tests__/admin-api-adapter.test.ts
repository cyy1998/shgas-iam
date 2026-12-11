import { expect, mock, test } from "bun:test";
import { createAdminAuthorizationPolicy } from "@backend/directory/authorization/admin";
import { CustomError } from "@backend/platform/runtime/errors";
import {
  defineAdminApiMutationOperation,
  defineAdminApiOperation,
} from "@backend/surfaces/admin/lib/admin-api-adapter";
import { router } from "@backend/surfaces/admin/lib/trpc";
import type { AdminBindings } from "@backend/surfaces/admin/middlewares/admin-bindings";
import { createAdminAuthorizationAdapter } from "@backend/surfaces/admin/routes/admin/authorization/authorization.adapter";
import {
  addTestAdminAuthorizationMiddleware,
  createTestAdminCallerContext,
  testAdminAuthorizationPolicy,
} from "@backend/surfaces/admin/testing/admin-authorization";
import { mountAdminRpc, readAdminError, requestAdminMutation } from "@backend/surfaces/admin/testing/admin-rpc";
import { NOT_FOUND } from "@iam/contracts-core/http";
import { captureRejection } from "@iam/test-support/assertions";
import { type inferRouterOutputs, TRPCError } from "@trpc/server";
import { Hono } from "hono";
import { z } from "zod";

type IsEqual<TActual, TExpected> =
  (<T>() => T extends TActual ? 1 : 2) extends <T>() => T extends TExpected ? 1 : 2 ? true : false;
type Assert<T extends true> = T;
const typedObjectOutputOperation = defineAdminApiOperation({
  type: "query",
  operationId: "admin.user.search",
  input: z.object({}),
  handler: async (): Promise<{ id: string }> => ({ id: "u-1" }),
});

const typedRouter = router({ operation: typedObjectOutputOperation.toTRPC() });
type _ProcedureOutput = Assert<IsEqual<inferRouterOutputs<typeof typedRouter>["operation"], { id: string }>>;

const usernameInput = z.object({ username: z.string() });

function fixture(roles: string[] = ["iam:user"]) {
  const warn = mock();
  const policy = createAdminAuthorizationPolicy({
    hrAdministrationScopeResolver: { resolveForActor: async () => null },
    logger: { warn },
  });
  const context = createTestAdminCallerContext({
    roles,
    actor: { userId: 7, username: "operator" },
    authorizationPolicy: policy,
  });
  return { warn, context, handler: mock(async () => true) };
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
    input: z.preprocess((value) => value, usernameInput),
    handler,
  });
  const caller = router({ remove: operation.toTRPC() }).createCaller(context);
  expect(await captureRejection(caller.remove(input))).toMatchObject({ code: "FORBIDDEN" });
  expect(handler).not.toHaveBeenCalled();
  expect(warn.mock.calls).toEqual(
    Array.from({ length: 1 }, () => [
      expect.objectContaining({
        action: "admin.user.delete",
        resourceType: "user",
        resourceIdentifier: identifier,
      }),
      "admin mutation authorization denied",
    ]),
  );
});

test("tRPC maps CustomError to the public error", async () => {
  const { context } = fixture(["iam:admin"]);
  const operation = defineAdminApiOperation({
    type: "query",
    operationId: "admin.user.detail",
    input: usernameInput,
    handler: async () => {
      throw new CustomError("missing", { httpStatus: NOT_FOUND });
    },
  });
  const caller = router({ detail: operation.toTRPC() }).createCaller(context);
  const failure = await captureRejection(caller.detail({ username: "missing" }));
  expect(failure).toBeInstanceOf(TRPCError);
  expect(failure).toMatchObject({ code: "NOT_FOUND", message: "missing" });
});

test("tRPC authorizes the operation and parses Zod transforms once before invoking handler", async () => {
  const policy = testAdminAuthorizationPolicy;
  const authorize = mock(policy.assertOperationAllowed);
  const context = createTestAdminCallerContext({
    authorizationPolicy: { ...policy, assertOperationAllowed: authorize },
  });

  let transformRuns = 0;
  const transformedInput = z.object({
    username: z.string().transform((value) => {
      transformRuns += 1;
      return value.trim().toLowerCase();
    }),
  });
  const handler = mock(async (input: { username: string }) => input.username);
  const operation = defineAdminApiOperation({
    type: "query",
    operationId: "admin.user.detail",
    input: transformedInput,
    handler,
  });

  const caller = router({ detail: operation.toTRPC() }).createCaller(context);
  const result = await caller.detail({ username: "  Alice  " });

  expect(result).toBe("alice");
  expect(authorize).toHaveBeenCalledTimes(1);
  expect(transformRuns).toBe(1);
  expect(handler).toHaveBeenCalledTimes(1);
  expect(handler).toHaveBeenCalledWith(
    { username: "alice" },
    expect.objectContaining({
      actor: context.actor,
      authorization: expect.objectContaining({ operationId: "admin.user.detail", isFullAdmin: true }),
      auditContext: expect.objectContaining({ actorType: "admin", actorUserId: 1, actorUsername: "admin" }),
    }),
  );
});

test("shares an in-flight HR scope within a tRPC batch and refreshes it on the next request", async () => {
  const scope = { rootOrganizationIds: [10], organizationIds: [10, 11] };
  const activeEmploymentRoles = [
    { organizationId: 11, roles: [{ roleCode: "iam:hr-admin", clientCode: "iam-admin" }] },
  ];
  const resolveForActor = mock(async () => scope);
  const authorizationPolicy = createAdminAuthorizationPolicy({
    hrAdministrationScopeResolver: { resolveForActor },
    logger: { warn: mock() },
  });
  const detail = defineAdminApiOperation({
    type: "query",
    operationId: "admin.organization.detail",
    input: z.object({ orgCode: z.string() }),
    handler: (_input, { authorization }) => ({ organizationIds: authorization.organization().organizationIds }),
  });
  const app = new Hono<AdminBindings>();
  addTestAdminAuthorizationMiddleware(app, { roles: ["iam:hr-admin"], actor: { activeEmploymentRoles } });
  mountAdminRpc(
    app,
    {
      authorization: createAdminAuthorizationAdapter().authorizationAdminRouter,
      organization: { detail: detail.toTRPC() },
    },
    { authorizationPolicy },
  );
  const batch = () => {
    const search = new URLSearchParams({ batch: "1", input: JSON.stringify({ 0: {}, 1: { orgCode: "HR" } }) });
    return app.request(`/rpc/admin.authorization.capabilitySummary,admin.organization.detail?${search}`);
  };

  const first = await batch();
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject([
    {
      result: {
        data: { visibleModules: ["user", "organization", "organizationResponsibility", "position", "employment"] },
      },
    },
    { result: { data: { organizationIds: [10, 11] } } },
  ]);
  expect(resolveForActor).toHaveBeenCalledTimes(1);
  expect(resolveForActor).toHaveBeenCalledWith(1, { preloadedEmployments: activeEmploymentRoles });

  resolveForActor.mockResolvedValue({ rootOrganizationIds: [10], organizationIds: [10] });
  const second = await batch();
  expect(second.status).toBe(200);
  expect(await second.json()).toMatchObject([
    { result: { data: { visibleModules: expect.any(Array) } } },
    { result: { data: { organizationIds: [10] } } },
  ]);
  expect(resolveForActor).toHaveBeenCalledTimes(2);
});

test.each(["actor", "policy"] as const)(
  "Admin tRPC fails closed before input parsing when the %s is missing",
  async (missing) => {
    const parse = mock((input: unknown) => input);
    const handler = mock(() => true);
    const operation = defineAdminApiMutationOperation({
      operationId: "admin.user.delete",
      input: z.preprocess(parse, usernameInput),
      handler,
    });
    const app = new Hono<AdminBindings>();
    if (missing !== "actor") addTestAdminAuthorizationMiddleware(app);
    mountAdminRpc(
      app,
      { user: { delete: operation.toTRPC() } },
      {
        authorizationPolicy: missing === "policy" ? null : undefined,
      },
    );
    const response = await requestAdminMutation(app, "admin.user.delete", { username: 42 });
    expect(response.status).toBe(403);
    expect(await readAdminError(response)).toMatchObject({ code: "FORBIDDEN" });
    expect(parse).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  },
);

test("an authenticated request for an unknown Admin tRPC procedure returns 404", async () => {
  const app = new Hono<AdminBindings>();
  addTestAdminAuthorizationMiddleware(app);
  mountAdminRpc(app, {});
  const response = await requestAdminMutation(app, "admin.unclassified", {});
  expect(response.status).toBe(404);
  expect(await readAdminError(response)).toMatchObject({ code: "NOT_FOUND" });
});

test("denies raw HR input before validation, reads the patch once, and logs the mutation denial", async () => {
  const resolveForActor = mock(async () => ({ rootOrganizationIds: [10], organizationIds: [10] }));
  const warn = mock();
  const authorizationPolicy = createAdminAuthorizationPolicy({
    hrAdministrationScopeResolver: { resolveForActor },
    logger: { warn },
  });
  const parse = mock((input: unknown) => input);
  const handler = mock(() => true);
  const operation = defineAdminApiMutationOperation({
    operationId: "admin.user.update",
    input: z.preprocess(parse, usernameInput.extend({ data: z.strictObject({ name: z.string() }) })),
    handler,
  });
  const readData = mock(() => ({ status: 1 }));
  const caller = router({ update: operation.toTRPC() }).createCaller(
    createTestAdminCallerContext({ roles: ["iam:hr-admin"], authorizationPolicy }),
  );
  const error = await captureRejection(
    caller.update({
      username: "worker",
      get data() {
        return readData();
      },
    }),
  );
  expect(error).toMatchObject({ code: "FORBIDDEN" });
  expect(readData).toHaveBeenCalledTimes(1);
  expect(parse).not.toHaveBeenCalled();
  expect(handler).not.toHaveBeenCalled();
  expect(resolveForActor).not.toHaveBeenCalled();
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
