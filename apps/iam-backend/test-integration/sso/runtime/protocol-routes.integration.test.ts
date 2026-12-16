import { expect, test } from "bun:test";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { createSsoApiApp } from "@backend/surfaces/sso/bootstrap";
import { parseSsoApiEnv } from "@backend/surfaces/sso/env";
import { createEntryEnvironment } from "../support/api-env.fixture";

const getDatabase = useDrizzlePostgresTestHarness();
const origin = "http://127.0.0.1:3000";

test.each(["production", "development"])("SSO API protocol route surface in %s", async (nodeEnv) => {
  const env = parseSsoApiEnv(
    createEntryEnvironment(
      { hostname: "127.0.0.1", port: 3000, temporaryDirectory: "/tmp" },
      {
        NODE_ENV: nodeEnv,
        IAM_SSO_API_DATABASE_URL: getDatabase().databaseUrl,
        IAM_SSO_API_REDIS_URL: process.env.IAM_TEST_REDIS_URL,
        IAM_SSO_API_LOG_LEVEL: "silent",
      },
    ),
  );
  const { app, close } = await createSsoApiApp({ env });
  try {
    const request = (path: string, method = "GET") => app.request(`http://request.example${path}`, { method });
    for (const [path, method] of [
      ["/auth/login/password", "POST"],
      ["/sso/thirdparty/oa", "GET"],
      ["/sso/third-party/wx", "GET"],
      ["/sso/wechat-qr", "POST"],
      ["/oidc/wechat-qr", "POST"],
    ] as const) {
      const retired = await request(path, method);
      expect(retired.status).toBe(404);
    }
    for (const path of ["/health", "/oidc/health"]) {
      const health = await request(path);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ status: "ok" });
      expect(health.headers.has("Access-Control-Allow-Origin")).toBe(false);
    }
    const documents = [
      "/oidc/.well-known/openid-configuration",
      "/oidc/.well-known/oauth-authorization-server",
      "/.well-known/oauth-authorization-server/oidc",
    ];
    let discovery: unknown;
    for (const path of [...documents, "/oidc/jwks"]) {
      const headers = { Origin: "https://rp.example", "X-Request-Id": "oidc-discovery-request" };
      const response = await app.request(path, { headers });
      const preflight = await app.request(path, {
        method: "OPTIONS",
        headers: { ...headers, "Access-Control-Request-Method": "GET" },
      });
      expect(response.status).toBe(200);
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("Access-Control-Allow-Methods")).toBe("GET");
      for (const result of [response, preflight]) {
        expect(result.headers.get("Access-Control-Allow-Origin")).toBe("*");
        expect(result.headers.get("Vary") ?? "").not.toMatch(/origin/iu);
        expect(result.headers.get("Cache-Control")).toBe("public, max-age=300");
        expect(result.headers.has("Pragma")).toBe(false);
        expect(result.headers.get("X-Request-Id")).toBe("oidc-discovery-request");
        expect(result.headers.get("Referrer-Policy")).toBe("no-referrer");
        expect(result.headers.get("Access-Control-Expose-Headers")).toBe("Retry-After, WWW-Authenticate");
      }
      if (path === "/oidc/jwks") continue;
      const metadata = await response.json();
      discovery ??= metadata;
      expect(metadata).toEqual(discovery);
    }
    expect(discovery).toMatchObject({
      issuer: `${origin}/oidc`,
      revocation_endpoint: `${origin}/oidc/revoke`,
      introspection_endpoint: `${origin}/oidc/introspect`,
      grant_types_supported: ["authorization_code", "refresh_token"],
    });
    const configuration = await request("/sso/.well-known/authentication-configuration");
    expect(configuration.status).toBe(200);
    expect(await configuration.json()).toMatchObject({
      data: {
        authorizationEndpoint: `${origin}/sso/authorize`,
        tokenRefreshEndpoint: `${origin}/sso/token/refresh`,
        logoutEndpoint: `${origin}/sso/logout`,
        thirdPartyOAEndpoint: `${origin}/sso/thirdparty/oa`,
      },
    });
    const sso = await request("/sso/doc");
    const oidc = await request("/oidc/doc");
    if (nodeEnv === "production") {
      expect(sso.status).toBe(404);
      expect(oidc.status).toBe(404);
      return;
    }
    expect(sso.status).toBe(200);
    expect(await sso.json()).toMatchObject({
      openapi: "3.1.0",
      paths: {
        "/sso/token": { post: expect.any(Object) },
        "/sso/token/refresh": { post: expect.any(Object) },
        "/sso/authz": { get: expect.any(Object) },
        "/sso/user-info": { get: expect.any(Object) },
      },
    });
    expect(oidc.status).toBe(200);
    expect(await oidc.json()).toMatchObject({
      openapi: "3.1.0",
      paths: {
        "/oidc/.well-known/openid-configuration": { get: expect.any(Object) },
        "/oidc/.well-known/oauth-authorization-server": { get: expect.any(Object) },
        "/oidc/token": { post: expect.any(Object) },
        "/oidc/revoke": { post: expect.any(Object) },
        "/oidc/introspect": { post: expect.any(Object) },
        "/oidc/session/end": { get: expect.any(Object), post: expect.any(Object) },
      },
    });
  } finally {
    await close();
  }
});
