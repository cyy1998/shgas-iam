import { expect, mock, test } from "bun:test";
import { CustomError } from "@backend/platform/runtime/errors";
import { defineAdminApiOperation } from "@backend/surfaces/admin/lib/admin-api-adapter";
import { router } from "@backend/surfaces/admin/lib/trpc";
import { createAdminAuthorizationPolicy } from "@backend/surfaces/admin/services/admin-authorization/admin-authorization.policy";
import { NOT_FOUND } from "@iam/contracts-core/http";
import { captureRejection } from "@iam/test-support/assertions";
import { type inferRouterOutputs, TRPCError } from "@trpc/server";
import { Context } from "hono";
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
  const variables = {
    adminAuthorizationPolicy: policy,
    userId: 7,
    username: "operator",
    userDetailDto: { roles },
  };
  const handler = mock(async () => true);
  const context = new Context(new Request("http://localhost/rpc"));
  for (const [key, value] of Object.entries(variables)) context.set(key, value);
  return { warn, context, handler };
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
    handler,
  });
  const caller = router({ remove: operation.toTRPC() }).createCaller({ hono: context });
  expect(await captureRejection(caller.remove(input as never))).toMatchObject({ code: "FORBIDDEN" });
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
  const caller = router({ detail: operation.toTRPC() }).createCaller({ hono: context });
  const failure = await captureRejection(caller.detail({ username: "missing" }));
  expect(failure).toBeInstanceOf(TRPCError);
  expect(failure).toMatchObject({ code: "NOT_FOUND", message: "missing" });
});

test("tRPC authorizes raw input once and parses Zod transforms once before invoking handler", async () => {
  const { context } = fixture(["iam:admin"]);
  const policy = context.get("adminAuthorizationPolicy" as never) as ReturnType<typeof createAdminAuthorizationPolicy>;
  let authInputChecks = 0;
  let authEvaluations = 0;
  context.set(
    "adminAuthorizationPolicy" as never,
    {
      ...policy,
      assertOperationInputAllowed: (input: Parameters<typeof policy.assertOperationInputAllowed>[0]) => {
        authInputChecks += 1;
        return policy.assertOperationInputAllowed(input);
      },
      assertOperationAllowed: async (input: Parameters<typeof policy.assertOperationAllowed>[0]) => {
        authEvaluations += 1;
        return await policy.assertOperationAllowed(input);
      },
    } as never,
  );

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

  const caller = router({ detail: operation.toTRPC() }).createCaller({ hono: context });
  const result = await caller.detail({ username: "  Alice  " });

  expect(result).toBe("alice");
  expect(authInputChecks).toBe(1);
  expect(authEvaluations).toBe(1);
  expect(transformRuns).toBe(1);
  expect(handler).toHaveBeenCalledTimes(1);
  expect(handler).toHaveBeenCalledWith({ username: "alice" }, { hono: context });
});
