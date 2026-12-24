import { describe, expect, test } from "bun:test";
import { createRouter } from "@backend/platform/http/core/create-router";
import { createErrorHandler } from "@backend/platform/http/middlewares/error-handler";
import { CustomSsoStateUnavailableError } from "@backend/protocols/custom-sso/authorization.error";
import { loginMobile, loginPassword } from "@backend/surfaces/auth/routes/auth/auth.routes";
import { createImageCaptchaRoutes } from "@backend/surfaces/auth/routes/open/image-captcha.routes";
import { capChallenge, capRedeem } from "@backend/surfaces/auth/routes/open/open.routes";
import { createRootSsoHandlers } from "@backend/surfaces/auth/routes/sso/sso.handlers";
import { loginOA, loginWX } from "@backend/surfaces/auth/routes/sso/sso.routes";
import { CommonErrorCode } from "@iam/contracts-core";
import { HttpStatusCodes, ok } from "@iam/contracts-core/http";
import pino from "pino";

const loginPasswordSchema = loginPassword.request.body.content["application/json"].schema;

type SchemaLike = {
  safeParse: (input: unknown) => { success: boolean };
};

function getJsonSchema(route: { responses: Record<number, unknown> }, status: number): SchemaLike {
  const response = route.responses[status] as {
    content?: {
      "application/json"?: {
        schema?: SchemaLike;
      };
    };
  };
  const schema = response.content?.["application/json"]?.schema;

  if (!schema) throw new Error(`Missing JSON schema for status ${status}`);

  return schema;
}

function expectCommonErrorResponses(route: { responses: Record<number, unknown> }) {
  const statuses = [
    HttpStatusCodes.BAD_REQUEST,
    HttpStatusCodes.UNAUTHORIZED,
    HttpStatusCodes.FORBIDDEN,
    HttpStatusCodes.NOT_FOUND,
    HttpStatusCodes.CONFLICT,
    HttpStatusCodes.UNPROCESSABLE_ENTITY,
    HttpStatusCodes.INTERNAL_SERVER_ERROR,
  ];

  for (const status of statuses) {
    expect(route.responses[status]).toBeDefined();
  }

  expect(
    getJsonSchema(route, HttpStatusCodes.BAD_REQUEST).safeParse({
      code: CommonErrorCode.BadRequest,
      data: null,
      message: "请求参数错误",
    }).success,
  ).toBe(true);
  expect(
    getJsonSchema(route, HttpStatusCodes.UNPROCESSABLE_ENTITY).safeParse({
      code: CommonErrorCode.ValidationFailed,
      data: {
        requestId: "req-1",
        issues: [
          {
            code: "invalid_type",
            path: ["name"],
            message: "Invalid input",
            extra: "preserved",
          },
        ],
      },
      message: "请求参数不合法",
    }).success,
  ).toBe(true);
  expect(
    getJsonSchema(route, HttpStatusCodes.INTERNAL_SERVER_ERROR).safeParse({
      code: CommonErrorCode.InternalError,
      data: {
        requestId: "req-1",
      },
      message: "服务器内部错误，请联系管理员并提供 requestId",
    }).success,
  ).toBe(true);
}

describe("auth routes", () => {
  test("login responses require the next step and only password can suggest binding", () => {
    const password = getJsonSchema(loginPassword, HttpStatusCodes.OK);
    const mobile = getJsonSchema(loginMobile, HttpStatusCodes.OK);
    for (const schema of [password, mobile]) {
      expect(schema.safeParse(ok({})).success).toBe(false);
      expect(schema.safeParse(ok({ nextStep: "unknown" })).success).toBe(false);
      expect(schema.safeParse(ok({ nextStep: "continue" })).success).toBe(true);
    }
    const suggestion = ok({ nextStep: "suggest_mobile_binding" });
    expect(password.safeParse(suggestion).success).toBe(true);
    expect(mobile.safeParse(suggestion).success).toBe(false);
  });

  test("password login accepts encrypted credential payload", () => {
    expect(
      loginPasswordSchema.safeParse({
        credential: "iam-login-v1.payload",
        capToken: "cap-token",
      }).success,
    ).toBe(true);
  });

  test("password and mobile login accept at most one well-formed continuation handle", () => {
    const mobile = loginMobile.request.body.content["application/json"].schema;
    for (const [schema, body] of [
      [loginPasswordSchema, { credential: "iam-login-v1.payload" }],
      [mobile, { phoneNumber: "17721462865", code: "001234" }],
    ] as const) {
      expect(schema.safeParse(body).success).toBe(true);
      const handle = "a".repeat(43);
      expect(schema.safeParse({ ...body, oidcReturn: handle, ssoReturn: handle }).success).toBe(false);
      expect(schema.safeParse({ ...body, protocol: "custom_sso", oidcReturn: handle }).success).toBe(false);
      expect(schema.safeParse({ ...body, protocol: "oidc", ssoReturn: handle }).success).toBe(false);
      for (const key of ["oidcReturn", "ssoReturn"]) {
        expect(schema.safeParse({ ...body, [key]: handle }).success).toBe(true);
        for (const value of ["", "invalid", null]) {
          expect(schema.safeParse({ ...body, [key]: value }).success).toBe(false);
        }
      }
    }
  });

  test("password login rejects legacy plaintext payload", () => {
    expect(
      loginPasswordSchema.safeParse({
        username: "138550",
        password: "1234",
      }).success,
    ).toBe(false);
  });

  test("normal JSON route documents common error responses", () => {
    expectCommonErrorResponses(loginPassword);
  });

  test("SSO redirect route preserves redirect success and documents common errors", () => {
    expect(loginWX.responses[HttpStatusCodes.MOVED_TEMPORARILY]).toEqual({
      description: "微信登录成功",
    });
    expectCommonErrorResponses(loginWX);
  });

  test("CAP protocol route preserves non-envelope success and documents common errors", () => {
    const capChallengeSchema = getJsonSchema(capChallenge, HttpStatusCodes.OK);

    expect(
      capChallengeSchema.safeParse({
        challenge: {
          c: 1,
          s: 2,
          d: 3,
        },
        expires: 60,
      }).success,
    ).toBe(true);
    expect(
      capChallengeSchema.safeParse({
        code: 200,
        data: {},
        message: "success",
      }).success,
    ).toBe(false);
    expectCommonErrorResponses(capChallenge);
  });
});

const callbackLogin = {
  loginWithOa: {
    execute: async () => ({
      kind: "authenticated" as const,
      token: "oa-session",
      isMobileSet: true,
      remainingSeconds: 64,
    }),
  },
  loginWithWechat: { execute: async () => ({ token: "wx-session", isMobileSet: true, remainingSeconds: 64 }) },
};

test("OA and WeChat login redirects apply all sensitive response headers", async () => {
  const handle = `tr_${"a".repeat(43)}`;
  const issued: unknown[] = [];
  const handlers = createRootSsoHandlers({
    retryAfterSeconds: 7,
    trustedResume: {
      async issue(input) {
        issued.push(input);
        return handle;
      },
    },
    authentication: callbackLogin,
    cookieSecure: false,
  });
  const app = createRouter().openapi(loginOA, handlers.loginOA).openapi(loginWX, handlers.loginWX);
  const target = "client=app&redirectUrl=https%3A%2F%2Fapp.example";
  for (const [path, token] of [
    ["/thirdparty/oa?loginid=user&ts=123&token=proof", "oa-session"],
    ["/third-party/wx?code=123", "wx-session"],
  ]) {
    const response = await app.request(`${path}&${target}&state=original`);
    expect(response.status).toBe(302);
    expect(issued.pop()).toEqual({
      client: "app",
      redirectUrl: "https://app.example",
      state: "original",
      rootToken: token,
    });
    expect(response.headers.get("Location")).toBe(`/sso/authorize?${target}&resumeHandle=${handle}&state=original`);
    expect(response.headers.get("Set-Cookie")).toContain(`global_session=${token}; Max-Age=64`);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Pragma")).toBe("no-cache");
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  }
});

test("OA and WeChat login map transient trusted-resume failures to retryable 503 with Retry-After", async () => {
  const handlers = createRootSsoHandlers({
    retryAfterSeconds: 7,
    trustedResume: {
      async issue() {
        throw new CustomSsoStateUnavailableError("unknown");
      },
    },
    authentication: callbackLogin,
    cookieSecure: false,
  });
  const app = createRouter().openapi(loginOA, handlers.loginOA).openapi(loginWX, handlers.loginWX);
  app.onError(createErrorHandler(pino({ level: "silent" })));
  const target = "client=app&redirectUrl=https%3A%2F%2Fapp.example";
  for (const path of ["/thirdparty/oa?loginid=user&ts=123&token=proof", "/third-party/wx?code=123"]) {
    const response = await app.request(`${path}&${target}`);
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("7");
    expect(await response.json()).toMatchObject({ code: CommonErrorCode.InternalError });
  }
});

test("CAP and image captcha issuance routes apply all sensitive response headers on success and validation errors", async () => {
  const app = createRouter()
    .openapi(capChallenge, (c) => c.json({ challenge: { c: 1, s: 1, d: 1 }, token: "ch", expires: 60 }, 200))
    .openapi(capRedeem, (c) => c.json({ success: true, token: "tk", expires: 60 }, 200))
    .route(
      "/",
      createImageCaptchaRoutes({
        createImageChallenge: async () => ({
          challengeId: "a".repeat(43),
          imageBase64: "data:image/svg+xml;base64,abc",
        }),
        verifyImageAnswer: async () => ({ result: "verified" as const, proof: "proof-token" }),
      }),
    );

  for (const [path, body, expectedStatus] of [
    ["/captcha/cap/site-1/challenge", undefined, 200],
    ["/captcha/cap/site-1/redeem", { token: "ch", solutions: [1] }, 200],
    ["/captcha/cap/site-1/redeem", { solutions: "invalid" }, 422],
    ["/captcha/image/challenge", { ticket: "ticket-1" }, 200],
    ["/captcha/image/challenge", {}, 422],
    ["/captcha/image/answer", { ticket: "ticket-1", challengeId: "a".repeat(43), answer: "1234" }, 200],
    ["/captcha/image/answer", {}, 422],
  ] as const) {
    const response = await app.request(path, {
      method: "POST",
      ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    expect(response.status).toBe(expectedStatus);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Pragma")).toBe("no-cache");
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  }
});
