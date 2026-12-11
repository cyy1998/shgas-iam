import { expect, mock, test } from "bun:test";
import { CustomError } from "@backend/platform/runtime/errors";
import { SystemLogEvent } from "@backend/platform/runtime/logger";
import { mapCustomErrorToTRPCError, publicProcedure, router } from "@backend/surfaces/admin/lib/trpc";
import { createTrpcRoute } from "@backend/surfaces/admin/routes/trpc/trpc.index";
import { CommonErrorCode } from "@iam/contracts-core";
import { NOT_FOUND } from "@iam/contracts-core/http";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { Hono } from "hono";
import { z } from "zod";

function createMockLogger() {
  const info = mock((..._args: unknown[]) => undefined);
  const warn = mock((..._args: unknown[]) => undefined);
  const error = mock((..._args: unknown[]) => undefined);
  return {
    info,
    warn,
    error,
    logger: {
      info,
      warn,
      error,
      bindings: () => ({ sourceApp: "iam-admin-api-test" }),
    },
  };
}

function createTestApp(logger: ReturnType<typeof createMockLogger>["logger"], unknownError = new Error("boom")) {
  const appRouter = router({
    known: publicProcedure.query(() => {
      try {
        throw new CustomError("missing", {
          code: DirectoryErrorCode.OrganizationNotFound,
          httpStatus: NOT_FOUND,
        });
      } catch (err) {
        mapCustomErrorToTRPCError(err);
      }
    }),
    internal: publicProcedure.query(() => {
      try {
        throw new CustomError();
      } catch (err) {
        mapCustomErrorToTRPCError(err);
      }
    }),
    validated: publicProcedure
      .input(z.strictObject({ id: z.number().int().positive() }))
      .mutation(({ input }) => input.id),
    unknown: publicProcedure.query(() => {
      throw unknownError;
    }),
  });
  const app = new Hono<{ Variables: { logger: typeof logger; requestId: string } }>();
  app.use("*", async (c, next) => {
    c.set("logger", logger);
    c.set("requestId", "req-trpc");
    await next();
  });
  app.route("/rpc", createTrpcRoute(appRouter));
  return app;
}

test("a mapped runtime error keeps its public code and logs request and trace correlation", async () => {
  const { logger, info, error } = createMockLogger();
  const response = await createTestApp(logger).request("/rpc/known", {
    headers: { traceparent: "00-11111111111111111111111111111111-2222222222222222-01" },
  });
  expect(response.status).toBe(NOT_FOUND);
  expect(await response.json()).toMatchObject({
    error: {
      message: "missing",
      data: { serviceCode: DirectoryErrorCode.OrganizationNotFound, serviceMessage: "missing", httpStatus: NOT_FOUND },
    },
  });
  expect(info).toHaveBeenCalledTimes(1);
  expect(error).not.toHaveBeenCalled();
  const fields = info.mock.calls[0]?.[0];
  expect(fields).toMatchObject({
    event: SystemLogEvent.ApiErrorHandled,
    surface: "trpc",
    sourceApp: "iam-admin-api-test",
    requestId: "req-trpc",
    traceId: "11111111111111111111111111111111",
    method: "GET",
    path: "/rpc/known",
    statusCode: NOT_FOUND,
    errorCode: DirectoryErrorCode.OrganizationNotFound,
    errorName: "CustomError",
    errorMessage: "missing",
    procedurePath: "known",
    procedureType: "query",
  });
  expect(fields).not.toHaveProperty("err");
});

test.each(["internal", "unknown"] as const)(
  "hides the details of %s tRPC errors from the client",
  async (procedure) => {
    const { logger, error } = createMockLogger();
    const internal = new Error("private-provider-diagnostic");
    const response = await createTestApp(logger, internal).request(`/rpc/${procedure}`);
    const body = await response.json();
    const message = "服务器内部错误，请联系管理员并提供 requestId";
    expect(response.status).toBe(500);
    expect(body).toMatchObject({
      error: {
        message,
        data: {
          serviceCode: CommonErrorCode.InternalError,
          serviceMessage: message,
          httpStatus: 500,
          requestId: "req-trpc",
        },
      },
    });
    expect(JSON.stringify(body)).not.toContain(internal.message);
    if (procedure === "unknown") {
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0]?.[0]).toMatchObject({
        event: SystemLogEvent.ApiErrorUnhandled,
        surface: "trpc",
        sourceApp: "iam-admin-api-test",
        requestId: "req-trpc",
        method: "GET",
        path: "/rpc/unknown",
        statusCode: 500,
        errorCode: CommonErrorCode.InternalError,
        errorName: "TRPCError",
        errorMessage: internal.message,
        err: internal,
        procedurePath: "unknown",
        procedureType: "query",
      });
    }
  },
);

test("reports validation failure without reflecting the rejected value", async () => {
  const { logger } = createMockLogger();
  const response = await createTestApp(logger).request("/rpc/validated", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "not-a-number" }),
  });
  const body = await response.json();
  expect(response.status).toBe(400);
  expect(body).toMatchObject({
    error: {
      message: "请求参数不合法",
      data: {
        serviceCode: CommonErrorCode.ValidationFailed,
        serviceMessage: "请求参数不合法",
        httpStatus: 400,
        requestId: "req-trpc",
      },
    },
  });
  expect(JSON.stringify(body)).not.toContain("not-a-number");
});
