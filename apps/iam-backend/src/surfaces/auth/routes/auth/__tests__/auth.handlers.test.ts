import { expect, mock, test } from "bun:test";
import { createRouter } from "@backend/platform/http/core/create-router";
import { createRootAuthHandlers } from "@backend/surfaces/auth/routes/auth/auth.handlers";
import { loginMobile, loginPassword } from "@backend/surfaces/auth/routes/auth/auth.routes";
import * as resp from "@iam/contracts-core/http";

const password = { credential: "iam-login-v1.payload", capToken: "cap-token" };
const mobile = { phoneNumber: "17721462865", code: "123456", capToken: "cap-token" };

function fixture(isMobileSet = true) {
  const parseLoginPasswordCredential = mock(async () => ({ username: "138550", password: "1234" }));
  const login = (token: string) => mock(async () => ({ token, remainingSeconds: 87, isMobileSet }));
  const services = { password: login("session-id"), mobile: login("mobile-session-id") };
  const createPrincipalSession = async () => {
    throw new Error("Unexpected session creation in the handler");
  };
  const handlers = createRootAuthHandlers({
    prepareLogin: async () => createPrincipalSession,
    authentication: {
      loginWithMobile: { execute: services.mobile },
      loginWithPassword: { execute: services.password },
    },
    loginCredentialParser: { parseLoginPasswordCredential },
    cookieSecure: true,
  });
  const app = createRouter()
    .basePath("/auth")
    .openapi(loginPassword, handlers.loginPassword)
    .openapi(loginMobile, handlers.loginMobile);
  app.onError((error, c) => c.text(error.message, 400));
  function post(method: keyof typeof services, body: object) {
    return app.request(`/auth/login/${method}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-request-id": "req-1",
        traceparent: "00-11111111111111111111111111111111-2222222222222222-01",
        "user-agent": "api-handler-test",
        "x-forwarded-for": "203.0.113.9",
      },
      body: JSON.stringify(body),
    });
  }
  return { post, services, createPrincipalSession, parseLoginPasswordCredential };
}

test.each([
  { method: "password", body: password, token: "session-id" },
  { method: "mobile", body: mobile, token: "mobile-session-id" },
] as const)(
  "$method login passes validated credentials and sets the issued session lifetime",
  async ({ method, body, token }) => {
    const f = fixture();
    const response = await f.post(method, body);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(resp.ok({ nextStep: "continue" }));
    if (method === "password") expect(f.parseLoginPasswordCredential).toHaveBeenCalledWith(password.credential);
    expect(f.services[method]).toHaveBeenCalledWith(
      method === "password" ? { capToken: "cap-token", password: "1234", username: "138550" } : mobile,
      {
        createPrincipalSession: f.createPrincipalSession,
        requestContext: {
          sourceApp: "auth-api",
          requestId: "req-1",
          traceId: "11111111111111111111111111111111",
          ip: "203.0.113.9",
          userAgent: "api-handler-test",
          route: `/auth/login/${method}`,
          method: "POST",
        },
      },
    );
    const cookie = response.headers.get("Set-Cookie");
    expect(cookie).toContain(`global_session=${token}; Max-Age=87`);
    expect(cookie).toContain("; Secure");
  },
);

test("only password login suggests binding when the account has no mobile", async () => {
  const { post } = fixture(false);
  expect(await (await post("password", password)).json()).toEqual(resp.ok({ nextStep: "suggest_mobile_binding" }));
  expect(await (await post("mobile", mobile)).json()).toEqual(resp.ok({ nextStep: "continue" }));
});

test("password login stops before the workflow when credential parsing fails", async () => {
  const f = fixture();
  f.parseLoginPasswordCredential.mockRejectedValueOnce(new Error("登录凭证无效"));
  const response = await f.post("password", password);
  expect(await response.text()).toBe("登录凭证无效");
  expect(f.services.password).not.toHaveBeenCalled();
  expect(response.headers.getSetCookie()).toEqual([]);
});

test("password login keeps successful and invalid requests out of caches and referrers", async () => {
  const { post } = fixture();
  for (const [body, status] of [
    [password, 200],
    [{}, 422],
  ] as const) {
    const response = await post("password", body);
    expect(response.status).toBe(status);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Pragma")).toBe("no-cache");
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  }
});
