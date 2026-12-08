import { expect, test } from "bun:test";
import { createSubjectAccessOperations } from "@backend/identity/subject-access";
import { OidcProtocolError } from "@backend/protocols/oidc/sso";
import { createOidcHttpRouter } from "@backend/surfaces/sso/routes/oidc/oidc.http";
import { Hono } from "hono";

const options = {
  authorization: {
    discovery() {
      throw new Error("unexpected");
    },
    forOperation() {
      throw new Error("redis://secret@internal/private");
    },
  },
  operations: createSubjectAccessOperations({
    store: {
      read: async () => {
        throw new Error("unexpected");
      },
    },
  }),
  issuer: "https://iam.example/oidc",
  loginEndpoint: "/login",
  secureCookies: true,
} satisfies Parameters<typeof createOidcHttpRouter>[0];

test.each([
  "/oidc",
  "https://iam.example/oidc/",
  "https://iam.example/oidc?",
  "https://iam.example/oidc#",
  "https://user@iam.example/oidc",
  "https://:password@iam.example/oidc",
  "ftp://iam.example/oidc",
])("OIDC HTTP rejects invalid issuer %s during router creation", (issuer) => {
  expect(() => createOidcHttpRouter({ ...options, issuer })).toThrow("OIDC issuer must be an HTTP(S) URL");
});

test("OIDC HTTP uses the normalized configured issuer as the UserInfo realm", async () => {
  const router = createOidcHttpRouter({
    ...options,
    issuer: "HTTPS://IAM.EXAMPLE:443/oidc",
    userInfo: {
      forOperation() {
        throw new Error("unexpected");
      },
    },
  });
  const headers = { Host: "another.example" };
  const missing = await router.request("/me", { headers });
  expect(missing.status).toBe(401);
  expect(missing.headers.get("WWW-Authenticate")).toBe('Bearer realm="https://iam.example/oidc"');
  const invalid = await router.request("/me?access_token=unused", { headers });
  expect(invalid.status).toBe(400);
  expect(invalid.headers.get("WWW-Authenticate")).toBe(
    'Bearer realm="https://iam.example/oidc", error="invalid_request"',
  );
});

test("OIDC HTTP reports safe protocol and dependency failure classifications without request secrets", async () => {
  const failures: unknown[] = [];
  const router = createOidcHttpRouter({
    ...options,
    reportProtocolFailure: (failure) => failures.push(failure),
  });
  const traceId = "1234567890abcdef1234567890abcdef";
  const headers = {
    "X-Request-Id": "oidc-error-request",
    traceparent: `00-${traceId}-1234567890abcdef-01`,
  };
  const protocol = await router.request("/auth?state=secret-state", {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: "{}",
  });
  expect(protocol.status).toBe(400);
  expect(protocol.headers.get("X-Request-Id")).toBe("oidc-error-request");
  const unavailable = await router.request("/auth?client_id=secret-client&state=secret-state", { headers });
  expect(unavailable.status).toBe(503);
  expect(unavailable.headers.get("Retry-After")).toBe("3");
  const app = new Hono().route("/oidc", router);
  const retiredQr = await app.request(
    "/oidc/wechat-qr/secret-qr-request-handle/complete?oidcReturn=secret-oidc-return",
    { method: "POST", headers: { "X-Request-Id": "oidc-qr-error-request" } },
  );
  expect(retiredQr.status).toBe(404);
  expect(failures).toEqual([
    {
      requestId: "oidc-error-request",
      traceId,
      errorCode: "invalid_request",
      outcome: "protocol",
      path: "/auth",
      statusCode: 400,
    },
    {
      requestId: "oidc-error-request",
      traceId,
      errorCode: "temporarily_unavailable",
      outcome: "unavailable",
      path: "/auth",
      statusCode: 503,
    },
  ]);
  expect(JSON.stringify(failures)).not.toContain("secret");
  const body = await unavailable.text();
  expect(body).not.toContain("redis");
  expect(body).not.toContain("secret");
});

test.each([
  new Error("Dependency unavailable"),
  new OidcProtocolError("temporarily_unavailable", "Dependency unavailable", 503),
])("OIDC HTTP uses the configured Retry-After for %p", async (failure) => {
  const router = createOidcHttpRouter({
    ...options,
    retryAfterSeconds: 11,
    authorization: {
      ...options.authorization,
      forOperation() {
        throw failure;
      },
    },
  });
  const response = await router.request("/auth");
  expect(response.status).toBe(503);
  expect(response.headers.get("Retry-After")).toBe("11");
});
