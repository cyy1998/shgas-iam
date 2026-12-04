import { describe, expect, mock, test } from "bun:test";
import type { AdminApiRestContext } from "@admin-api/lib/admin-api-adapter";
import { getAdminOperationId } from "@admin-api/lib/admin-api-adapter";
import { createEmploymentAdapter } from "@admin-api/routes/admin/employment/employment.adapter";
import { createEmploymentRoute } from "@admin-api/routes/admin/employment/employment.index";
import { AdminMutationCommittedError } from "@admin-api/services/admin-mutation/admin-mutation";
import { createErrorHandler } from "@iam/api-core/middlewares";
import { ApiErrorCode, EmploymentStatus } from "@iam/contracts";
import {
  EmploymentAlreadyExistsError,
  EmploymentNotEditableError,
  EmploymentNotFoundError,
} from "@iam/domain/employment";
import { UserNotFoundError } from "@iam/domain/user";
import { captureRejection } from "@iam/test-support/assertions";
import { TRPCError } from "@trpc/server";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import type { Context } from "hono";
import { Hono } from "hono";
import {
  addTestAdminAuthorizationMiddleware,
  getTestAdminAuthorizationValue,
} from "../../../../testing/admin-authorization";

function createRestContext(username: string) {
  return {
    get: mock((key: string) => {
      const authorizationValue = getTestAdminAuthorizationValue(key);
      if (authorizationValue !== undefined) return authorizationValue;
      if (key === "userId") return 1001;
      if (key === "username") return "admin";
      if (key === "requestId") return "req-1";
      if (key === "traceId") return "trace-1";
      return undefined;
    }),
    req: {
      header: mock((name: string) => (name === "x-trace-id" ? "trace-1" : undefined)),
      method: "POST",
      path: `/admin/employments/${username}/resign`,
      valid: mock(() => ({ username })),
    },
    json: mock((body: unknown) => body),
  } as unknown as AdminApiRestContext & {
    get: ReturnType<typeof mock>;
    req: { valid: ReturnType<typeof mock> };
    json: ReturnType<typeof mock>;
  };
}

describe("admin employment adapter", () => {
  test("exposes explicit Pause and Resume lifecycle commands", async () => {
    const execute = mock(async () => ({ changed: true, result: null }));
    const adapter = createEmploymentAdapter({
      changeEmploymentAvailability: { execute },
      createEmployment: { execute: mock(async () => ({ changed: true, result: { id: 10 } })) },
      employmentService: {},
      resignUser: { execute: mock(async () => ({ changed: true, result: null })) },
    } as any);
    const context = createRestContext("unused");
    const caller = adapter.employmentAdminRouter.createCaller({
      hono: context as unknown as Context,
    });

    expect(await caller.pause({ id: 4 })).toEqual({ changed: true, result: null });
    expect(
      await caller.resume({
        id: 4,
        expectedAncestorOrgCode: "COMPANY",
      }),
    ).toEqual({ changed: true, result: null });

    expect(execute).toHaveBeenNthCalledWith(
      1,
      {
        command: "pause",
        employmentId: 4,
      },
      {
        authorization: expect.objectContaining({ kind: "full" }),
        auditContext: expect.objectContaining({ actorType: "admin", actorUserId: 1001 }),
      },
    );
    expect(execute).toHaveBeenNthCalledWith(
      2,
      {
        command: "resume",
        employmentId: 4,
        expectedAncestorOrgCode: "COMPANY",
      },
      {
        authorization: expect.objectContaining({ kind: "full" }),
        auditContext: expect.objectContaining({ actorType: "admin", actorUserId: 1001 }),
      },
    );
  });

  test("rejects lifecycle fields from the generic Employment edit contract", async () => {
    const updateEmployment = mock(async () => ({ changed: true, result: null }));
    const adapter = createEmploymentAdapter({
      changeEmploymentAvailability: { execute: mock(async () => ({ changed: true, result: null })) },
      createEmployment: { execute: mock(async () => ({ changed: true, result: { id: 10 } })) },
      endEmployment: { execute: mock(async () => ({ changed: true, result: null })) },
      updateEmployment: { execute: updateEmployment },
      resignUser: { execute: mock(async () => ({ changed: true, result: null })) },
    } as any);
    const caller = adapter.employmentAdminRouter.createCaller({
      hono: createRestContext("unused") as unknown as Context,
    });

    expect(
      await captureRejection(
        caller.update({
          id: 4,
          data: { status: EmploymentStatus.Enable },
        } as any),
      ),
    ).toBeInstanceOf(TRPCError);
    expect(
      await captureRejection(
        caller.update({
          id: 4,
          data: { isPrimary: true },
        } as any),
      ),
    ).toBeInstanceOf(TRPCError);

    expect(updateEmployment).not.toHaveBeenCalled();
  });

  test("maps legacy organization codes through REST and tRPC under the same operation ID", async () => {
    const created = { changed: true, result: { id: 10 } };
    const execute = mock(async () => created);
    const adapter = createEmploymentAdapter({ createEmployment: { execute } } as never);
    const operationId = "admin.employment.create";
    expect(getAdminOperationId(adapter.employmentsCreate)).toBe(operationId);
    expect(getAdminOperationId(adapter.employmentAdminRouter.create)).toBe(operationId);
    const input = {
      username: "zhangsan",
      deptOrgCode: "ORG",
      companyOrgCode: "COMPANY",
      posCode: "DEV",
      isPrimary: false,
      startTime: "2020-01-01",
      endTime: "2020-02-01",
    };
    const app = new Hono();
    addTestAdminAuthorizationMiddleware(app);
    app.route("/admin", createEmploymentRoute(adapter));
    const rest = await app.request("/admin/employments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    expect(rest.status).toBe(200);
    expect(await rest.json()).toEqual({ code: 200, data: created, message: "success" });
    const caller = adapter.employmentAdminRouter.createCaller({ hono: createRestContext("unused") });
    expect(await caller.create(input)).toEqual(created);
    expect(execute).toHaveBeenCalledTimes(2);
    for (const index of [1, 2]) {
      expect(execute).toHaveBeenNthCalledWith(
        index,
        {
          username: "zhangsan",
          orgCode: "ORG",
          expectedAncestorOrgCode: "COMPANY",
          posCode: "DEV",
          isPrimary: false,
          startTime: "2020-01-01",
          endTime: "2020-02-01",
          description: undefined,
        },
        expect.objectContaining({ auditContext: expect.objectContaining({ actorType: "admin" }) }),
      );
    }
  });

  test("keeps the tRPC resignUser key, input, result, and normalized audit context", async () => {
    const execute = mock(async () => ({ changed: true, result: null }));
    const adapter = createEmploymentAdapter({
      employmentService: {},
      resignUser: { execute },
    } as any);
    const context = createRestContext("zhangsan");
    const caller = adapter.employmentAdminRouter.createCaller({
      hono: context as unknown as Context,
    });

    const result = await caller.resignUser({ username: "zhangsan" });
    expect(result).toEqual({ changed: true, result: null });
    expect(execute).toHaveBeenCalledWith(
      { username: "zhangsan" },
      {
        auditContext: expect.objectContaining({
          actorType: "admin",
          actorUserId: 1001,
          requestId: "req-1",
          traceId: "trace-1",
        }),
        authorization: expect.objectContaining({
          kind: "full",
          organizationIds: null,
        }),
      },
    );
  });

  for (const committed of [true, false]) {
    test(`public resignation transports distinguish ${committed ? "confirmed commit" : "unknown failure"}`, async () => {
      const error = committed ? new AdminMutationCommittedError() : new Error("private transaction failure");
      const execute = mock(async () => {
        throw error;
      });
      const adapter = createEmploymentAdapter({ employmentService: {}, resignUser: { execute } } as any);
      const app = new Hono();
      addTestAdminAuthorizationMiddleware(app);
      app.onError(createErrorHandler({ error: mock(), warn: mock(), info: mock() }));
      app.route("/admin", createEmploymentRoute(adapter));
      const response = await app.request("/admin/employments/users/zhangsan/resign", { method: "POST" });
      const rest = await response.json();
      const serviceCode = committed ? ApiErrorCode.AdminMutationCommitted : ApiErrorCode.InternalError;
      expect(response.status).toBe(500);
      expect(rest).toMatchObject({ code: serviceCode });
      expect(rest).not.toHaveProperty("changed");
      expect(JSON.stringify(rest)).not.toContain("private transaction failure");

      const trpcResponse = await fetchRequestHandler({
        endpoint: "/trpc",
        req: new Request("http://localhost/trpc/resignUser", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: "zhangsan" }),
        }),
        router: adapter.employmentAdminRouter,
        createContext: () => ({ hono: createRestContext("zhangsan") as unknown as Context }),
      });
      const trpc = await trpcResponse.json();
      expect(trpcResponse.status).toBe(500);
      expect(trpc).toMatchObject({
        error: {
          data: {
            code: "INTERNAL_SERVER_ERROR",
            httpStatus: 500,
            serviceCode,
          },
        },
      });
      expect(trpc).not.toHaveProperty("result");
      expect(JSON.stringify(trpc)).not.toContain("private transaction failure");
      expect(execute).toHaveBeenCalledTimes(2);
    });
  }

  test("preserves REST errors and normalizes tRPC user-not-found errors", async () => {
    const error = new UserNotFoundError("用户不存在");
    const execute = mock(async () => {
      throw error;
    });
    const adapter = createEmploymentAdapter({
      employmentService: {},
      resignUser: { execute },
    } as any);
    const restContext = createRestContext("missing");

    expect(
      await captureRejection(
        Promise.resolve(
          adapter.employmentsResignUser(
            restContext as unknown as Parameters<typeof adapter.employmentsResignUser>[0],
            async () => {},
          ),
        ),
      ),
    ).toBe(error);

    const caller = adapter.employmentAdminRouter.createCaller({
      hono: createRestContext("missing") as unknown as Context,
    });
    try {
      await caller.resignUser({ username: "missing" });
      throw new Error("expected tRPC resignation to fail");
    } catch (err) {
      expect(err).toBeInstanceOf(TRPCError);
      expect((err as TRPCError).code).toBe("NOT_FOUND");
      expect((err as TRPCError).message).toBe("用户不存在");
    }
  });

  test.each([true, false])(
    "exposes Set and Clear Primary outcomes through both protocols: changed=%s",
    async (changed) => {
      const outcome = { changed, result: null };
      const execute = mock(async () => outcome);
      const adapter = createEmploymentAdapter({
        employmentService: {},
        managePrimaryEmployment: { execute },
      } as any);
      const context = createRestContext("unused");
      context.req.valid.mockImplementation(() => ({ id: 4 }));
      const caller = adapter.employmentAdminRouter.createCaller({ hono: context as unknown as Context });
      for (const handler of [adapter.employmentsSetPrimary, adapter.employmentsClearPrimary]) {
        const response = await handler(context as unknown as Parameters<typeof handler>[0], async () => {});
        expect(response).toMatchObject({ code: 200, data: outcome });
      }
      const set = await caller.setPrimary({ id: 4 });
      const clear = await caller.clearPrimary({ id: 4 });
      expect(set).toEqual(outcome);
      expect(clear).toEqual(outcome);
    },
  );

  test("delegates Transfer with an explicit Primary choice to the lifecycle interface", async () => {
    const execute = mock(async () => ({ changed: true, result: { id: 10 } }));
    const adapter = createEmploymentAdapter({
      employmentService: {},
      resignUser: { execute: mock(async () => ({ changed: true, result: null })) },
      transferEmployment: { execute },
    } as any);
    const context = createRestContext("unused");
    const caller = adapter.employmentAdminRouter.createCaller({
      hono: context as unknown as Context,
    });

    const outcome = await caller.transfer({
      id: 4,
      data: {
        newOrgCode: "TARGET_ORG",
        expectedAncestorOrgCode: "COMPANY",
        newPosCode: "TARGET_POS",
        isPrimary: false,
        description: null,
      },
    });
    expect(outcome).toEqual({ changed: true, result: { id: 10 } });
    context.req.valid.mockImplementation((target: string) =>
      target === "param" ? { id: 4 } : { newOrgCode: "TARGET_ORG", newPosCode: "TARGET_POS", isPrimary: false },
    );
    const rest = await adapter.employmentsTransfer(
      context as unknown as Parameters<typeof adapter.employmentsTransfer>[0],
      async () => {},
    );
    expect(rest).toMatchObject({ code: 200, data: outcome });

    expect(execute).toHaveBeenCalledWith(
      {
        employmentId: 4,
        newOrgCode: "TARGET_ORG",
        expectedAncestorOrgCode: "COMPANY",
        newPosCode: "TARGET_POS",
        isPrimary: false,
        description: null,
      },
      expect.objectContaining({
        authorization: expect.objectContaining({
          kind: "full",
          organizationIds: null,
        }),
        auditContext: expect.objectContaining({ actorType: "admin", actorUserId: 1001 }),
      }),
    );
  });

  test.each([
    [new EmploymentNotFoundError(), "NOT_FOUND"],
    [new EmploymentNotEditableError(), "CONFLICT"],
    [new EmploymentAlreadyExistsError(), "CONFLICT"],
  ] as const)("preserves lifecycle failure semantics across Primary and Transfer", async (error, code) => {
    const execute = mock(async () => {
      throw error;
    });
    const adapter = createEmploymentAdapter({
      employmentService: {},
      managePrimaryEmployment: { execute },
      transferEmployment: { execute },
    } as any);
    const context = createRestContext("unused");
    context.req.valid.mockImplementation((target: string) =>
      target === "param" ? { id: 4 } : { newOrgCode: "ORG", newPosCode: "POS", isPrimary: false },
    );
    const caller = adapter.employmentAdminRouter.createCaller({ hono: context as unknown as Context });
    for (const run of [
      () => caller.setPrimary({ id: 4 }),
      () => caller.clearPrimary({ id: 4 }),
      () => caller.transfer({ id: 4, data: { newOrgCode: "ORG", newPosCode: "POS", isPrimary: false } }),
    ]) {
      const failure = await run().catch((cause: unknown) => cause);
      expect(failure).toBeInstanceOf(TRPCError);
      expect(failure).toMatchObject({ code });
    }
    for (const handler of [
      adapter.employmentsSetPrimary,
      adapter.employmentsClearPrimary,
      adapter.employmentsTransfer,
    ]) {
      let failure: unknown;
      try {
        await handler(context as unknown as Parameters<typeof handler>[0], async () => {});
      } catch (cause) {
        failure = cause;
      }
      expect(failure).toBe(error);
    }
  });

  test("rejects Transfer without an explicit Primary choice or with legacy lifecycle fields", async () => {
    const execute = mock(async () => ({ changed: true, result: { id: 10 } }));
    const adapter = createEmploymentAdapter({
      employmentService: {},
      resignUser: { execute: mock(async () => ({ changed: true, result: null })) },
      transferEmployment: { execute },
    } as any);
    const caller = adapter.employmentAdminRouter.createCaller({
      hono: createRestContext("unused") as unknown as Context,
    });

    expect(
      await captureRejection(
        caller.transfer({
          id: 4,
          data: {
            newOrgCode: "TARGET_ORG",
            newPosCode: "TARGET_POS",
          },
        } as any),
      ),
    ).toBeInstanceOf(TRPCError);
    expect(
      await captureRejection(
        caller.transfer({
          id: 4,
          data: {
            newOrgCode: "TARGET_ORG",
            newPosCode: "TARGET_POS",
            isPrimary: false,
            inheritPrimary: true,
            startTime: "2020-01-01",
            endTime: null,
            status: 1,
          },
        } as any),
      ),
    ).toBeInstanceOf(TRPCError);

    expect(execute).not.toHaveBeenCalled();
  });
});
