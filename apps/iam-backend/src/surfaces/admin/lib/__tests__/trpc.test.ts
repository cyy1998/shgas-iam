import { expect, test } from "bun:test";
import { BadRequestError, CustomError } from "@backend/platform/runtime/errors";
import { CommonErrorCode } from "@iam/contracts-core";
import { BAD_REQUEST, NOT_FOUND } from "@iam/contracts-core/http";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { TRPCError } from "@trpc/server";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { Hono } from "hono";
import { z } from "zod";
import {
  createTRPCContext,
  getApiRuntimeErrorFormatterData,
  mapCustomErrorToTRPCError,
  publicProcedure,
  router,
} from "../trpc";

class DomainLikeBusinessError extends Error {
  readonly code = DirectoryErrorCode.OrganizationNotFound;
  readonly httpStatus = NOT_FOUND;

  constructor() {
    super("组织不存在");
    this.name = "OrganizationNotFoundError";
  }
}

test.each([
  {
    error: new CustomError("组织不存在", { code: DirectoryErrorCode.OrganizationNotFound, httpStatus: NOT_FOUND }),
    code: "NOT_FOUND",
  },
  { error: new DomainLikeBusinessError(), code: "NOT_FOUND" },
  { error: new CustomError("bad input", { httpStatus: BAD_REQUEST }), code: "BAD_REQUEST" },
  { error: new BadRequestError("非法请求"), code: "BAD_REQUEST" },
])("maps $error.name to $code and preserves the original cause", ({ error, code }) => {
  try {
    mapCustomErrorToTRPCError(error);
  } catch (caught) {
    expect(caught).toBeInstanceOf(TRPCError);
    expect(caught).toMatchObject({ code, cause: error });
    return;
  }
  throw new Error("Expected tRPC mapping to throw");
});

test("leaves an unknown error untouched", () => {
  const error = new Error("boom");
  expect(() => mapCustomErrorToTRPCError(error)).toThrow(error);
  expect(getApiRuntimeErrorFormatterData(error)).toBeNull();
});

const secret = "private-diagnostic";
const app = new Hono<{ Variables: { requestId: string } }>();
const procedures = router({
  unexpected: publicProcedure.query(() => {
    throw new Error(secret);
  }),
  internal: publicProcedure.query(() =>
    mapCustomErrorToTRPCError(new CustomError(secret, { httpStatus: 500, code: CommonErrorCode.InternalError })),
  ),
  invalid: publicProcedure.input(z.object({ value: z.number() })).query(({ input }) => input),
  missing: publicProcedure.query(() => mapCustomErrorToTRPCError(new DomainLikeBusinessError())),
  badRequest: publicProcedure.query(() => mapCustomErrorToTRPCError(new BadRequestError("非法请求"))),
});
app.get("/trpc/*", (c) => {
  c.set("requestId", "req-trpc");
  return fetchRequestHandler({
    endpoint: "/trpc",
    req: c.req.raw,
    router: procedures,
    createContext: () => createTRPCContext({ honoCtx: c }),
  });
});

test.each([
  { procedure: "unexpected", status: 500, serviceCode: CommonErrorCode.InternalError },
  { procedure: "internal", status: 500, serviceCode: CommonErrorCode.InternalError },
  { procedure: "invalid", status: 400, serviceCode: CommonErrorCode.ValidationFailed },
])(
  "formats $procedure without leaking diagnostics and includes the request ID",
  async ({ procedure, status, serviceCode }) => {
    const response = await app.request(
      `/trpc/${procedure}?input=${encodeURIComponent(JSON.stringify({ value: secret }))}`,
    );
    const body = await response.text();
    expect(response.status).toBe(status);
    expect(body).not.toContain(secret);
    const { error } = JSON.parse(body);
    expect({ error }).toMatchObject({ error: { data: { serviceCode, httpStatus: status, requestId: "req-trpc" } } });
    expect(error.data).not.toHaveProperty("stack");
  },
);

test.each([
  {
    procedure: "missing",
    status: 404,
    serviceCode: DirectoryErrorCode.OrganizationNotFound,
    serviceMessage: "组织不存在",
  },
  { procedure: "badRequest", status: 400, serviceCode: CommonErrorCode.BadRequest, serviceMessage: "非法请求" },
])(
  "delivers the business code and message for $procedure",
  async ({ procedure, status, serviceCode, serviceMessage }) => {
    const response = await app.request(`/trpc/${procedure}`);
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({
      error: { data: { serviceCode, serviceMessage, httpStatus: status } },
    });
  },
);
