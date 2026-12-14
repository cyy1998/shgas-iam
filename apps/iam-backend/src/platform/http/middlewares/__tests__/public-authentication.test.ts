import { expect, test } from "bun:test";
import {
  createSubjectAccessOperations,
  SubjectAccessDisabledError,
  SubjectAccessUnavailableError,
} from "@backend/identity/subject-access";
import { createErrorHandler } from "@backend/platform/http/middlewares/error-handler";
import { createPublicAuthenticationHandler } from "@backend/platform/http/middlewares/public-authentication";
import type { PublicBindings } from "@backend/platform/http/types/lib";
import { AuthzUnauthorizedError } from "@backend/platform/runtime/errors";
import { CommonErrorCode } from "@iam/contracts-core";
import { Hono } from "hono";
import pino from "pino";

const subjectIdentifier = "00000000-0000-4000-8000-000000001001";

function fixture(accessError?: Error) {
  const mismatch = new AuthzUnauthorizedError("Client or purpose mismatch");
  const operations = createSubjectAccessOperations({
    store: {
      async read() {
        if (accessError) throw accessError;
        return { kind: "present" as const, userId: 1, enabled: true, accessVersion: 1 };
      },
    },
  });
  const app = new Hono<PublicBindings>();
  app.onError(createErrorHandler(pino({ level: "silent" })));
  app.use(
    createPublicAuthenticationHandler({
      authenticate: (token, clientCode) =>
        operations.run(async (operation) => {
          if (token === "wrong-purpose") throw mismatch;
          if (token !== (clientCode === "iam" ? "root" : "local") && token !== "raw header token") {
            throw new AuthzUnauthorizedError("未登录");
          }
          await operation.acquireForLogin(subjectIdentifier);
          return { subjectIdentifier, authenticatedClientCode: clientCode };
        }),
      shouldPreserveSessionCookie: (error) => error === mismatch,
      retryAfterSeconds: 7,
    }),
  );
  app.get("/", (c) => c.json(c.var));
  app.get("/denied", () => {
    throw new AuthzUnauthorizedError("下游拒绝请求");
  });
  return app;
}

test.each(["iam", "gateway"])(
  "uses the %s session cookie before Authorization and sets the authenticated subject",
  async (client) => {
    const response = await fixture().request("/", {
      headers: {
        Client: client,
        Cookie: "global_session=root; local_gateway_session=local",
        Authorization: "stale-header",
      },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ subjectIdentifier, authenticatedClientCode: client });
  },
);

test("preserves the session cookie when Subject Access is unavailable", async () => {
  const response = await fixture(new SubjectAccessUnavailableError()).request("/", {
    headers: { Client: "iam", Cookie: "global_session=root" },
  });
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ code: CommonErrorCode.SubjectAccessUnavailable });
  expect(response.headers.get("Retry-After")).toBe("7");
  expect(response.headers.getSetCookie()).toEqual([]);
});

test("clears the source cookie when Subject Access is disabled", async () => {
  const response = await fixture(new SubjectAccessDisabledError()).request("/", {
    headers: { Client: "iam", Cookie: "global_session=root; local_gateway_session=local" },
  });
  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({ code: CommonErrorCode.SessionInvalid });
  expect(response.headers.getSetCookie()).toEqual([
    "global_session=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax",
  ]);
});

test("keeps the authenticated cookie when the downstream handler rejects the request", async () => {
  const response = await fixture().request("/denied", {
    headers: { Client: "iam", Cookie: "global_session=root" },
  });
  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({ code: CommonErrorCode.Unauthorized, message: "下游拒绝请求" });
  expect(response.headers.getSetCookie()).toEqual([]);
});

test("uses the raw Authorization header when the requested Client has no session cookie", async () => {
  const response = await fixture().request("/", {
    headers: { Client: "gateway", Cookie: "global_session=root", Authorization: "raw header token" },
  });
  expect(response.status).toBe(200);
});

test("clears the invalid source cookie without falling back to a valid header", async () => {
  const response = await fixture().request("/", {
    headers: {
      Client: "gateway",
      Cookie: "global_session=root; local_gateway_session=invalid",
      Authorization: "raw header token",
    },
  });
  expect(response.status).toBe(401);
  expect(response.headers.getSetCookie()).toEqual([
    "local_gateway_session=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax",
  ]);
});

test("preserves the source cookie when its Client or purpose does not match", async () => {
  const response = await fixture().request("/", {
    headers: { Client: "gateway", Cookie: "local_gateway_session=wrong-purpose" },
  });
  expect(response.status).toBe(401);
  expect(response.headers.getSetCookie()).toEqual([]);
});

test.each([undefined, "a".repeat(65)])(
  "rejects a missing or malformed Client header (%s) before authenticating",
  async (client) => {
    const headers = new Headers({ Authorization: "raw header token" });
    if (client !== undefined) headers.set("Client", client);

    const response = await fixture().request("/", { headers });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: CommonErrorCode.BadRequest });
    expect(response.headers.getSetCookie()).toEqual([]);
  },
);
