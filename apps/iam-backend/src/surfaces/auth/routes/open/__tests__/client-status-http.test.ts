import { expect, test } from "bun:test";
import { type GenericClientRecord, toGenericClientRuntimeDto } from "@backend/directory/domain/client";
import createApp from "@backend/platform/http/core/create-app";
import { defineConfig } from "@backend/platform/http/core/define-config";
import { createOpenHandlers } from "@backend/surfaces/auth/routes/open/open.handlers";
import { createOpenRoute } from "@backend/surfaces/auth/routes/open/open.index";
import { ClientStatus } from "@iam/contracts-core";
import pino from "pino";

function unexpectedCall(): never {
  throw new Error("This request must not use unrelated dependencies");
}

function fixture({ clientCode = "portal", wechatQrEnabled = false } = {}) {
  const source = {
    id: 1,
    clientCode,
    clientName: "Portal",
    clientSecret: "INTERNAL-SECRET-SENTINEL",
    status: ClientStatus.Maintenance,
    url: "https://portal.example.test",
    description: "Private operational description",
    isDelete: false,
    createTime: new Date("2026-01-01T00:00:00.000Z"),
    updateTime: new Date("2026-01-01T00:00:00.000Z"),
    ssoSecret: "SSO-SECRET-SENTINEL",
    ssoConfig: { credentials: { secret: "NESTED-CONFIG-SECRET-SENTINEL" } },
    extAttributes: { credentials: { secret: "NESTED-EXTENSION-SECRET-SENTINEL" } },
  } satisfies GenericClientRecord & Record<string, unknown>;
  let currentSource: GenericClientRecord | null = source;
  const clientService = {
    async getClientByCode(code: string) {
      return currentSource?.clientCode === code ? toGenericClientRuntimeDto(currentSource) : null;
    },
    async getClientBySecret(secret: string) {
      return currentSource?.clientSecret === secret ? toGenericClientRuntimeDto(currentSource) : null;
    },
  };
  const handlers = createOpenHandlers({
    wechatQrEnabled,
    clientService,
    accountRecovery: {
      requestPasswordResetCode: { execute: unexpectedCall },
      resetPassword: { execute: unexpectedCall },
    },
    recoveryRateLimit: { enforceSendSource: unexpectedCall },
    publicSourceIp: () => undefined,
    logger: { warn() {} },
    readSmsPolicy: async () => ({ cooldownSeconds: 37 }),
    auditLogWriter: { recordAuditLog: unexpectedCall },
    humanVerification: {
      createChallenge: unexpectedCall,
      ensureActionAllowed: unexpectedCall,
      isValidSiteKey: unexpectedCall,
      redeemChallenge: unexpectedCall,
    },
    humanRiskService: { recordOpenUserInfoLookup: unexpectedCall },
    smsChallenge: { issue: unexpectedCall },
    smsLogin: { checkLoginSource: unexpectedCall },
    userService: { getUserMobileByUsername: unexpectedCall, getActiveUserByMobile: unexpectedCall },
  });
  const logger = pino({ enabled: false });
  const app = createApp(
    defineConfig({
      prefix: "",
      openapi: { enabled: true, docEndpoint: "/doc" },
      tiers: [{ name: "auth", title: "Auth" }],
    }),
    {
      env: { NODE_ENV: "test" },
      logger,
      routes: {
        "src/routes/auth/open.index.ts": { default: createOpenRoute(handlers) },
      },
      middlewares: {},
    },
  );
  return {
    app,
    removeSource() {
      currentSource = null;
    },
  };
}

test("anonymous Client status returns only public metadata from the generic Client record", async () => {
  const { app } = fixture();
  const response = await app.request("/auth/client/status?clientCode=portal");
  const body = await response.json();
  expect(response.status).toBe(200);
  expect(body).toEqual({
    code: 200,
    message: "success",
    data: {
      clientCode: "portal",
      clientName: "Portal",
      status: ClientStatus.Maintenance,
      url: "https://portal.example.test",
    },
  });
});

test("anonymous Client status preserves a successful null for an absent Client", async () => {
  const f = fixture();
  f.removeSource();
  const response = await f.app.request("/auth/client/status?clientCode=portal");
  const body = await response.json();
  expect(response.status).toBe(200);
  expect(body).toEqual({ code: 200, message: "success", data: null });
});

test.each([
  [".", "."],
  ["..", ".."],
  ["%252E", "%2E"],
])("anonymous Client status resolves query value %s as Client Code %s", async (queryValue, clientCode) => {
  const { app } = fixture({ clientCode });
  const response = await app.request(`/auth/client/status?clientCode=${queryValue}`);
  const body = await response.json();
  expect(response.status).toBe(200);
  expect(body.data).toMatchObject({ clientCode, clientName: "Portal" });
});

test.each([false, true])(
  "anonymous capability discovery reports wechatQrEnabled=%s without caching",
  async (enabled) => {
    const { app } = fixture({ wechatQrEnabled: enabled });
    const response = await app.request("/auth/capabilities");
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(body).toEqual({ code: 200, message: "success", data: { wechatQrEnabled: enabled } });
  },
);

test("capability discovery documents its response in OpenAPI", async () => {
  const { app } = fixture();
  const response = await app.request("/auth/doc");
  const document = await response.json();
  expect(response.status).toBe(200);
  const responseSchema = document.paths["/auth/capabilities"].get.responses["200"].content["application/json"].schema;
  expect(responseSchema.properties.data).toEqual({ $ref: "#/components/schemas/AuthCapabilities" });
});

test("the public OpenAPI response advertises only the explicit public Client fields", async () => {
  const { app } = fixture();
  const response = await app.request("/auth/doc");
  const document = await response.json();
  expect(response.status).toBe(200);
  const statusSchema = document.components.schemas.PublicClientStatus;
  expect(statusSchema.type).toEqual(["object", "null"]);
  expect(Object.keys(statusSchema.properties).sort()).toEqual(["clientCode", "clientName", "status", "url"]);
  expect(statusSchema.required.toSorted()).toEqual(["clientCode", "clientName", "status", "url"]);
  const operation = document.paths["/auth/client/status"].get;
  expect(operation.parameters).toEqual([
    { name: "clientCode", in: "query", required: true, schema: { type: "string" } },
  ]);
  const responseSchema = operation.responses["200"].content["application/json"].schema;
  expect(responseSchema.properties.data).toEqual({ $ref: "#/components/schemas/PublicClientStatus" });
});
