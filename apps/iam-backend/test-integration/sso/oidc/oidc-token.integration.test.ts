import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import { createMaintenanceInventory, createMaintenanceVerifier } from "@backend/identity/session-kernel/maintenance";
import type { OidcTokenResponse } from "@backend/protocols/oidc/sso";
import { OidcExchangeFailure } from "@backend/protocols/oidc/sso";
import { ClientSsoProtocol, ClientStatus, OidcClientType, OidcTokenEndpointAuthMethod } from "@iam/contracts-core";
import { captureRejection, createDeferredLatch } from "@iam/test-support/assertions";
import { createTestResourceCleanupStack } from "@iam/test-support/external-test-resources";
import { expireRedisKey, oidcFixture as fixture, type OidcFixtureOptions, useSsoRedis } from "../support/sso-testkit";

const redisHarness = useSsoRedis();

async function setup({
  confidential = false,
  ...options
}: Omit<OidcFixtureOptions, "withTokens"> & {
  confidential?: boolean;
} = {}) {
  const resources = createTestResourceCleanupStack();
  try {
    const f = await fixture(redisHarness(), { ...options, withTokens: true });
    resources.registerCleanup(f.close);
    if (confidential) {
      await f.setClient((value) => ({
        ...value,
        ssoConfig:
          value.ssoConfig?.protocol === ClientSsoProtocol.Oidc
            ? { ...value.ssoConfig, clientType: OidcClientType.Confidential }
            : null,
      }));
    }
    await f.login();
    const basic = (secret = "current secret:+") =>
      `Basic ${Buffer.from(`${encodeURIComponent(f.clientId)}:${encodeURIComponent(secret)}`).toString("base64")}`;
    async function authorize(extra: Record<string, string> = {}) {
      const response = await f.authorize(extra);
      expect(response.status).toBe(303);
      const code = new URL(response.headers.get("Location")!).searchParams.get("code")!;
      const record = await f.oidcState.readCode(f.clientId, code);
      if (!record) throw new Error("Expected issued Code");
      return {
        code,
        record,
        target: {
          kind: "clientSession" as const,
          id: record.clientSessionId,
          instance: record.clientSessionInstance,
          userSessionId: record.userSessionId,
          subjectIdentifier: f.subjectIdentifier,
          clientId: f.clientId,
        },
      };
    }
    async function exchange(code: string, extra: Record<string, string> = {}, headers: Record<string, string> = {}) {
      return await f.request("/oidc/token", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          ...(confidential ? { Authorization: basic() } : {}),
          ...headers,
        },
        body: new URLSearchParams({
          client_id: f.clientId,
          grant_type: "authorization_code",
          code,
          redirect_uri: "https://rp.example/callback",
          code_verifier: "v".repeat(43),
          ...extra,
        }),
      });
    }
    async function resolve(bearer: string) {
      return await f.operations.run((operation) =>
        f.oidcTokens!.forOperation(operation, f.issuer).resolveAccessToken(bearer),
      );
    }
    async function issueAccessToken(code: string) {
      const response = await exchange(code);
      expect(response.status).toBe(200);
      const value: OidcTokenResponse = await response.json();
      return value.access_token;
    }
    const userInfo = (bearer: string) => f.request("/oidc/me", { headers: { Authorization: `Bearer ${bearer}` } });
    return { ...f, authorizeCode: authorize, exchange, resolve, basic, issueAccessToken, userInfo };
  } catch (failure) {
    return await resources.cleanupAfterFailure(failure);
  }
}

for (const confidential of [false, true]) {
  test(`OIDC real token HTTP ${confidential ? "Basic" : "Public"} signs current RSA and stores fixed original identity`, async () => {
    const f = await setup({ confidential, listen: true, ...(confidential ? { clientId: "应用+client:é" } : {}) });
    try {
      const issued = await f.authorizeCode({
        nonce: "bound-nonce",
        scope: "openid profile phone iam:employments iam:authorization email",
      });
      const before = { reads: f.state.reads, acquisitions: f.state.acquisitions };
      const response = await f.exchange(issued.code);
      expect(response.status).toBe(200);
      const value: OidcTokenResponse = await response.json();
      expect(value).toMatchObject({
        token_type: "Bearer",
        expires_in: 45,
        scope: "openid profile phone iam:employments iam:authorization",
      });
      expect(f.state.reads - before.reads).toBe(1);
      expect(f.state.acquisitions - before.acquisitions).toBe(1);
      const [header, payload, signature] = value.id_token.split(".");
      expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual({
        alg: "RS256",
        kid: "current",
        typ: "JWT",
      });
      const jwksResponse = await f.request("/oidc/jwks", { headers: { Origin: "https://any.example" } });
      const jwks = await jwksResponse.json();
      expect(jwks.keys.map((key: { kid: string }) => key.kid)).toEqual(["current", "previous"]);
      expect(Object.keys(jwks.keys[0]).sort()).toEqual(["alg", "e", "kid", "kty", "n", "use"]);
      expect(
        verify(
          "RSA-SHA256",
          Buffer.from(`${header}.${payload}`),
          createPublicKey({ key: jwks.keys[0], format: "jwk" }),
          Buffer.from(signature!, "base64url"),
        ),
      ).toBe(true);
      const record = await f.oidcState.readToken(value.access_token);
      if (!record) throw new Error("Expected issued OIDC Token");
      const resolved = await f.resolve(value.access_token);
      expect(JSON.parse(Buffer.from(payload!, "base64url").toString())).toEqual({
        sub: f.subjectIdentifier,
        iss: "https://iam.example/oidc",
        aud: f.clientId,
        iat: Math.floor(record.issuedAt / 1000),
        exp: Math.floor(record.expiresAt / 1000),
        auth_time: Math.floor(resolved.observation.userSession.authTime / 1000),
        amr: ["pwd"],
        nonce: "bound-nonce",
        preferred_username: "test",
        name: "测试",
        phone_number: "17721462865",
      });
      expect(record).toMatchObject({
        purpose: "oidc_access",
        clientId: f.clientId,
        userSessionId: issued.record.userSessionId,
        clientSessionId: issued.record.clientSessionId,
      });
      expect(record.id).not.toBe(value.access_token);
      const consumed = await f.oidcState.readCode(f.clientId, issued.code);
      expect(consumed).toBeNull();
      const original = await f.scope.inspect(issued.target);
      await f.resolve(value.access_token);
      expect(await f.scope.inspect(issued.target)).toEqual(original);
      await f.authorizeCode();
      expect(await f.oidcState.readToken(value.access_token)).toEqual(record);
      expect(f.state.credentialReads).toBe(confidential ? 1 : 0);
      const discovery = await (await f.request("/oidc/.well-known/openid-configuration")).json();
      expect(discovery).toMatchObject({
        token_endpoint: "https://iam.example/oidc/token",
        jwks_uri: "https://iam.example/oidc/jwks",
        token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
        id_token_signing_alg_values_supported: ["RS256"],
      });
    } finally {
      await f.close();
    }
  });
}

for (const failure of [
  "wrong-secret",
  "unknown-secret",
  "malformed",
  "missing-root",
  "missing-session",
  "wrong-client",
  "wrong-root",
] as const) {
  test(`OIDC ${failure} never passes authentication/location and preserves Code/session`, async () => {
    const f = await setup({ confidential: true });
    try {
      const issued = await f.authorizeCode();
      const before = await f.scope.inspect(issued.target);
      let code = issued.code;
      const headers: Record<string, string> = {};
      const extra: Record<string, string> = {};
      if (failure === "wrong-secret") headers.Authorization = f.basic("wrong");
      if (failure === "unknown-secret") f.state.secretFailure = true;
      if (failure === "malformed") code = "broken";
      if (failure === "missing-root" || failure === "wrong-root")
        code = `${code.split(".")[0]}.${randomUUID()}.${issued.record.clientSessionId}`;
      if (failure === "missing-session") code = `${code.split(".")[0]}.${issued.record.userSessionId}.${randomUUID()}`;
      if (failure === "wrong-client") extra.client_id = "another-client";
      const response = await f.exchange(code, extra, headers);
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(await f.oidcState.readCode(f.clientId, issued.code)).toEqual(issued.record);
      expect(await f.scope.inspect(issued.target)).toEqual(before);
      expect(await f.oidcState.tokens()).toEqual([]);
      expect(f.reports).toEqual([]);
    } finally {
      await f.close();
    }
  });
}

test.each([
  ["pkce", "consumed"],
  ["missing", "missing"],
  ["consume-after", "unknown"],
  ["sign", "consumed"],
  ["permission", "consumed"],
  ["payload-expiry", "consumed"],
  ["corrupt", "corrupt"],
] as const)("Confidential OIDC reports %s with the exact exchange effect", async (failure, consumption) => {
  const f = await setup({ confidential: true });
  try {
    const issued = await f.authorizeCode();
    const extra: Record<string, string> = {};
    let code = issued.code;
    if (failure === "pkce") extra.code_verifier = "x".repeat(43);
    if (failure === "missing")
      code = `${"x".repeat(43)}.${issued.record.userSessionId}.${issued.record.clientSessionId}`;
    if (failure === "consume-after") f.oidcState.failNext("takeCode", true);
    if (failure === "sign") f.state.signFailure = true;
    if (failure === "permission") f.state.permission = "disabled";
    if (failure === "payload-expiry") await f.oidcState.patchCode(f.clientId, code, { expiresAt: Date.now() - 1 });
    if (failure === "corrupt") await f.oidcState.corruptCode(f.clientId, code);
    const response = await f.exchange(code, extra);
    const unavailable = ["consume-after", "sign", "corrupt"].includes(failure);
    expect(response.status).toBe(unavailable ? 503 : 400);
    expect(await response.json()).toMatchObject({ error: unavailable ? "temporarily_unavailable" : "invalid_grant" });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(f.reports.at(-1)).toMatchObject({
      consumption,
      effect: { kind: "none" },
      ...(failure === "corrupt" ? { failure: "state_corrupt" } : {}),
    });
    expect(Boolean(await f.oidcState.readCode(f.clientId, issued.code))).toBe(failure === "missing");
    expect((await f.scope.inspect(issued.target)).record?.state).toBe("active");
    expect(await f.oidcState.tokens()).toEqual([]);
  } finally {
    await f.close();
  }
});

test("Public OIDC burns a Code after a PKCE mismatch and preserves the existing Access Token", async () => {
  const f = await setup();
  try {
    const first = await f.authorizeCode();
    const bearer = await f.issueAccessToken(first.code);
    const pending = await f.authorizeCode();
    expect(pending.target).toEqual(first.target);

    const rejected = await f.exchange(pending.code, { code_verifier: "x".repeat(43) });
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({ error: "invalid_grant" });
    expect(f.reports.at(-1)).toMatchObject({ consumption: "consumed", effect: { kind: "none" } });
    const retry = await f.exchange(pending.code);
    expect(retry.status).toBe(400);
    expect(await retry.json()).toMatchObject({ error: "invalid_grant" });
    expect((await f.userInfo(bearer)).status).toBe(200);
  } finally {
    await f.close();
  }
});

for (const confidential of [false, true]) {
  const clientType = confidential ? "Confidential" : "Public";

  test(`${clientType} OIDC rejects an unknown Code and preserves the existing Access Token`, async () => {
    const f = await setup({ confidential, listen: true });
    try {
      const issued = await f.authorizeCode();
      const bearer = await f.issueAccessToken(issued.code);
      const { userSessionId, clientSessionId } = issued.record;
      const unknown = `${randomBytes(32).toString("base64url")}.${userSessionId}.${clientSessionId}`;

      const rejected = await f.exchange(unknown);
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({ error: "invalid_grant" });
      expect(f.reports.at(-1)).toMatchObject({ consumption: "missing", effect: { kind: "none" } });
      expect((await f.userInfo(bearer)).status).toBe(200);
    } finally {
      await f.close();
    }
  });

  test(`${clientType} OIDC Code replay revokes only the Access Token issued for that Code`, async () => {
    const f = await setup({ confidential, listen: true });
    try {
      const first = await f.authorizeCode();
      const firstBearer = await f.issueAccessToken(first.code);
      const tombstones = (await f.oidcState.snapshot()).filter(({ key }) => key.includes(":code-used:"));
      expect(tombstones.map(({ expiresAt }) => expiresAt)).toEqual([first.record.expiresAt]);
      const second = await f.authorizeCode();
      expect(second.target).toEqual(first.target);
      const secondBearer = await f.issueAccessToken(second.code);
      expect((await f.userInfo(firstBearer)).status).toBe(200);

      for (const status of ["removed", "missing"]) {
        const replay = await f.exchange(first.code);
        expect(replay.status).toBe(400);
        expect(await replay.json()).toMatchObject({ error: "invalid_grant" });
        expect(f.reports.at(-1)).toMatchObject({
          consumption: "missing",
          effect: { kind: "replay_token_revoked", status },
        });
        const denied = await f.userInfo(firstBearer);
        expect(denied.status).toBe(401);
        expect(await denied.json()).toMatchObject({ error: "invalid_token" });
        expect((await f.userInfo(secondBearer)).status).toBe(200);
      }
    } finally {
      await f.close();
    }
  });
}

test("OIDC HTTP Basic and form errors retain standard bodies", async () => {
  const f = await setup();
  try {
    const issued = await f.authorizeCode();
    for (const [headers, body] of [
      [{ "Content-Type": "application/json" }, "{}"],
      [{ "Content-Type": "application/x-www-form-urlencoded" }, "grant_type=authorization_code"],
    ] as const) {
      const response = await f.request("/oidc/token", { method: "POST", headers, body });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "invalid_request" });
    }
    const malformedBasic = await f.request("/oidc/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: "Basic broken" },
      body: "",
    });
    expect(malformedBasic.status).toBe(401);
    expect(malformedBasic.headers.get("WWW-Authenticate")).toBe('Basic realm="oidc"');
    expect(await malformedBasic.json()).toMatchObject({ error: "invalid_client" });
    expect(await f.oidcState.readCode(f.clientId, issued.code)).toEqual(issued.record);
  } finally {
    await f.close();
  }
});

test("OIDC token preflight lets the browser send the request", async () => {
  const f = await setup();
  try {
    const preflight = await f.request("/oidc/token", {
      method: "OPTIONS",
      headers: {
        Origin: "https://rp.example",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe("https://rp.example");
    expect(preflight.headers.get("Cache-Control")).toBe("no-store");
    expect(preflight.headers.get("Pragma")).toBe("no-cache");
  } finally {
    await f.close();
  }
});

test.each([
  [false, "https://rp.example", "https://rp.example"],
  [false, "https://unregistered.example", null],
  [false, "null", null],
  [true, "https://rp.example", null],
  [true, "https://unregistered.example", null],
] as const)("OIDC token exchanges Code for Confidential=%s and Origin=%s", async (confidential, origin, allowed) => {
  const f = await setup({ confidential });
  try {
    const issued = await f.authorizeCode();
    const response = await f.exchange(issued.code, {}, { Origin: origin });
    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(allowed);
    expect(response.headers.get("Access-Control-Allow-Credentials")).toBeNull();
    expect(response.headers.get("Vary")).toBe("Origin");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Pragma")).toBe("no-cache");
    const value: OidcTokenResponse = await response.json();
    const resolved = await f.resolve(value.access_token);
    expect(resolved.observation.clientSession.instance).toBe(issued.record.clientSessionInstance);
    expect(f.reports).toEqual([]);
  } finally {
    await f.close();
  }
});

test.each(["removed", "missing", "replaced"] as const)(
  "Public OIDC delivery failure reports Token compensation as %s",
  async (status) => {
    const f = await setup();
    try {
      const first = await f.authorizeCode();
      const firstBearer = await f.issueAccessToken(first.code);
      const issued = await f.authorizeCode();
      expect(issued.target).toEqual(first.target);
      const replacementId = randomUUID();
      let bearer = "";
      let failure: unknown;
      try {
        await f.operations.run((operation) =>
          f.oidcTokens!.forOperation(operation, f.issuer).exchange(
            {
              clientId: f.clientId,
              authentication: "none",
              code: issued.code,
              grantType: "authorization_code",
              redirectUri: issued.record.redirectUri,
              codeVerifier: "v".repeat(43),
            },
            async (value) => {
              bearer = value.access_token;
              const record = await f.oidcState.readToken(bearer);
              if (!record) throw new Error("Expected prepared Access Token");
              if (status !== "removed") {
                const entries = await f.oidcState.snapshot();
                const prepared = entries.find(({ key }) => key.endsWith(`:token:${record.digest}`));
                if (!prepared) throw new Error("Expected prepared Token storage key");
                if (status === "missing") await f.oidcState.redis.del(prepared.key);
                else
                  await f.oidcState.redis.set(
                    prepared.key,
                    JSON.stringify({ ...record, id: replacementId }),
                    "KEEPTTL",
                  );
              }
              throw new Error("Delivery response lost");
            },
          ),
        );
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(OidcExchangeFailure);
      expect(failure).toMatchObject({
        consumption: "consumed",
        failure: { message: "Delivery response lost" },
        effect: { kind: "token_compensated", status },
      });
      if (status !== "replaced") {
        expect(await f.oidcState.readToken(bearer)).toBeNull();
        expect((await f.userInfo(bearer)).status).toBe(401);
      } else {
        expect(await f.oidcState.readToken(bearer)).toMatchObject({ id: replacementId });
      }
      expect((await f.userInfo(firstBearer)).status).toBe(200);
    } finally {
      await f.close();
    }
  },
);

test("OIDC cannot consume the Code when the located relationship is corrupt", async () => {
  const f = await setup();
  try {
    const issued = await f.authorizeCode();
    const restore = await f.scope.corruptRecord(issued.target);
    const corrupt = await f.exchange(issued.code);
    expect(corrupt.status).toBe(503);
    expect(f.reports).toEqual([]);
    await restore();
    expect(await f.oidcState.readCode(f.clientId, issued.code)).toEqual(issued.record);
    expect((await f.scope.inspect(issued.target)).record?.state).toBe("active");
  } finally {
    await f.close();
  }
});

for (const confidential of [false, true]) {
  test.each(["failed", "terminated", "unknown"] as const)(
    `${confidential ? "Confidential" : "Public"} OIDC falls back to exact ClientSession revocation after ambiguous Token removal (%s)`,
    async (status) => {
      const f = await setup({ confidential });
      const removal = createDeferredLatch();
      const revocation = createDeferredLatch();
      let restore: (() => Promise<void>) | undefined;
      try {
        const issued = await f.authorizeCode();
        let bearer = "";
        const failure = await captureRejection(
          f.operations.run((operation) =>
            f.oidcTokens!.forOperation(operation, f.issuer).exchange(
              {
                clientId: f.clientId,
                ...(confidential
                  ? { authentication: "client_secret_basic", clientSecret: "current secret:+", clientIp: "192.0.2.10" }
                  : { authentication: "none" }),
                code: issued.code,
                grantType: "authorization_code",
                redirectUri: issued.record.redirectUri,
                codeVerifier: "v".repeat(43),
              },
              async (value) => {
                bearer = value.access_token;
                if (status === "unknown") {
                  f.oidcState.beforeNext("removeToken", async () => {
                    await removal.wait();
                    throw new Error("Token removal rejected after deadline");
                  });
                  f.scope.afterNext("revoke", revocation.wait);
                } else {
                  f.oidcState.failNext("removeToken");
                  if (status === "failed") restore = await f.scope.corruptRecord(issued.target);
                }
                throw new Error("Delivery response lost");
              },
            ),
          ),
        );
        expect(failure).toBeInstanceOf(OidcExchangeFailure);
        expect(failure).toMatchObject({
          consumption: "consumed",
          failure: { message: "Delivery response lost" },
          effect: { kind: "client_session_revoked", revocation: { status, target: issued.target } },
        });
        expect(await f.oidcState.readCode(f.clientId, issued.code)).toBeNull();
        expect(await f.oidcState.readToken(bearer)).not.toBeNull();
        if (status === "failed") {
          await restore?.();
          expect((await f.scope.inspect(issued.target)).record?.state).toBe("active");
          return;
        }
        expect((await f.userInfo(bearer)).status).toBe(401);
        expect((await f.scope.inspect(issued.target)).record?.state).toBe("terminated");
        const newer = await f.authorizeCode();
        expect(newer.target).not.toEqual(issued.target);
        removal.release();
        revocation.release();
        expect((await f.scope.inspect(newer.target)).record?.state).toBe("active");
      } finally {
        removal.release();
        revocation.release();
        await f.close();
      }
    },
  );
}

test("OIDC client authentication and status precede token parameters and preserve the original grant", async () => {
  const f = await setup({ confidential: true });
  try {
    const issued = await f.authorizeCode();
    await f.setClient((value) => ({ ...value, status: ClientStatus.Maintenance }));
    const rejected = await f.exchange("", { grant_type: "" }, { Authorization: f.basic("wrong") });
    expect(rejected.status).toBe(401);
    expect(await rejected.json()).toMatchObject({ error: "invalid_client" });
    for (const [status, httpStatus, error] of [
      [ClientStatus.Maintenance, 503, "temporarily_unavailable"],
      [ClientStatus.Disable, 400, "unauthorized_client"],
    ] as const) {
      await f.setClient((value) => ({ ...value, status }));
      const incomplete = await f.exchange("", { grant_type: "refresh_token" });
      expect(incomplete.status).toBe(httpStatus);
      expect(await incomplete.json()).toMatchObject({ error });
      const valid = await f.exchange(issued.code);
      expect(valid.status).toBe(httpStatus);
      expect(await valid.json()).toMatchObject({ error });
    }
    expect(await f.oidcState.readCode(f.clientId, issued.code)).toEqual(issued.record);
    expect((await f.scope.inspect(issued.target)).record?.state).toBe("active");
    expect(f.reports).toEqual([]);
    await f.setClient((value) => ({ ...value, status: ClientStatus.Enable }));
    const recovered = await f.exchange(issued.code);
    expect(recovered.status).toBe(200);
  } finally {
    await f.close();
  }
});

test("OIDC validates token parameters and grant type before parsing Code or locating its session", async () => {
  const f = await setup();
  try {
    const issued = await f.authorizeCode();
    const restore = await f.scope.corruptRecord(issued.target);
    try {
      for (const code of ["", "malformed", issued.code]) {
        const duplicate = await f.request("/oidc/token", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams([
            ["client_id", f.clientId],
            ["code", code],
            ["grant_type", "refresh_token"],
            ["code_verifier", "v".repeat(43)],
            ["code_verifier", "v".repeat(43)],
          ]),
        });
        expect(duplicate.status).toBe(400);
        expect(await duplicate.json()).toMatchObject({
          error: "invalid_request",
          error_description: "Invalid token parameters",
        });
        for (const [parameters, error, description] of [
          [{ grant_type: "" }, "invalid_request", "grant_type is required"],
          [{ grant_type: "client_credentials" }, "unsupported_grant_type", "Grant type is not supported"],
        ] as const) {
          const response = await f.exchange(code, parameters);
          expect(response.status).toBe(400);
          expect(await response.json()).toMatchObject({ error, error_description: description });
        }
      }
    } finally {
      await restore();
    }
    expect(await f.oidcState.readCode(f.clientId, issued.code)).toEqual(issued.record);
    expect((await f.scope.inspect(issued.target)).record?.state).toBe("active");
    expect(f.reports).toEqual([]);
  } finally {
    await f.close();
  }
});

test("OIDC rejects missing required parameters and malformed redirect URIs before consuming a Code", async () => {
  const f = await setup({ confidential: true });
  try {
    const invalid: Record<string, string>[] = [
      { code: "" },
      { grant_type: "" },
      { redirect_uri: "" },
      { redirect_uri: "broken" },
    ];
    for (const extra of invalid) {
      const next = await f.authorizeCode();
      const response = await f.exchange(next.code, extra);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "invalid_request" });
      const remains = await f.oidcState.readCode(f.clientId, next.code);
      expect(remains).toEqual(next.record);
    }
    const bound = await f.authorizeCode();
    const missingVerifier = await f.exchange(bound.code, { code_verifier: "" });
    expect(missingVerifier.status).toBe(400);
    expect(await missingVerifier.json()).toMatchObject({ error: "invalid_request" });
    expect(await f.oidcState.readCode(f.clientId, bound.code)).toBeNull();
    expect((await f.scope.inspect(bound.target)).record?.state).toBe("active");
  } finally {
    await f.close();
  }
});

test("OIDC client_secret_post requires its configured method and rejects ambiguous or malformed credentials", async () => {
  const f = await setup();
  try {
    const publicCode = await f.authorizeCode();
    const secret = "current secret:+";
    expect((await f.exchange(publicCode.code, { client_secret: secret })).status).toBe(400);
    expect((await f.exchange(publicCode.code)).status).toBe(200);
    await f.setClient((value) => {
      if (value.ssoConfig?.protocol !== ClientSsoProtocol.Oidc) throw new Error("Expected OIDC configuration");
      return {
        ...value,
        ssoConfig: {
          ...value.ssoConfig,
          clientType: OidcClientType.Confidential,
          tokenEndpointAuthMethod: OidcTokenEndpointAuthMethod.ClientSecretPost,
        },
      };
    });
    const issued = await f.authorizeCode();
    const basic = await f.exchange(issued.code, {}, { Authorization: f.basic() });
    expect(basic.status).toBe(401);
    expect(basic.headers.get("WWW-Authenticate")).toBe('Basic realm="oidc"');
    const none = await f.exchange(issued.code);
    expect(none.status).toBe(400);
    expect(await none.json()).toMatchObject({ error: "invalid_client" });
    expect(none.headers.has("WWW-Authenticate")).toBe(false);
    const wrongSecret = await f.exchange(issued.code, { client_secret: "wrong" });
    expect(wrongSecret.status).toBe(400);
    expect(await wrongSecret.json()).toMatchObject({ error: "invalid_client" });
    expect(wrongSecret.headers.has("WWW-Authenticate")).toBe(false);

    const invalidAuthorization = await f.exchange(issued.code, {}, { Authorization: "Bearer unused" });
    expect(invalidAuthorization.status).toBe(401);
    expect(invalidAuthorization.headers.get("WWW-Authenticate")).toBe('Basic realm="oidc"');
    expect(await invalidAuthorization.json()).toMatchObject({ error: "invalid_client" });

    const both = await f.exchange(issued.code, { client_secret: secret }, { Authorization: f.basic() });
    expect(both.status).toBe(400);
    expect(await both.json()).toEqual({
      error: "invalid_request",
      error_description: "Multiple client authentication methods are not allowed",
    });
    const duplicate = await f.request("/oidc/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams([
        ["client_id", f.clientId],
        ["client_secret", secret],
        ["client_secret", secret],
      ]),
    });
    expect(duplicate.status).toBe(400);
    expect(await duplicate.json()).toMatchObject({ error: "invalid_request" });
    for (const client_secret of ["", "secret\u0000"]) {
      const malformed = await f.exchange(issued.code, { client_secret });
      expect(malformed.status).toBe(400);
      expect(await malformed.json()).toMatchObject({ error: "invalid_request" });
    }
    const accepted = await f.exchange(issued.code, { client_secret: secret });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ token_type: "Bearer" });
  } finally {
    await f.close();
  }
});

test("OIDC Basic and Post failures share a client and IP rate limit", async () => {
  const f = await setup({ clientAuthWindowSeconds: 60 });
  try {
    await f.setClient((value) => {
      if (value.ssoConfig?.protocol !== ClientSsoProtocol.Oidc) throw new Error("Expected OIDC configuration");
      return {
        ...value,
        ssoConfig: {
          ...value.ssoConfig,
          clientType: OidcClientType.Confidential,
          tokenEndpointAuthMethod: OidcTokenEndpointAuthMethod.ClientSecretPost,
        },
      };
    });
    const issued = await f.authorizeCode();
    const ip = { "X-Forwarded-For": "192.0.2.10" };
    for (let attempt = 0; attempt < 5; attempt++) {
      const denied =
        attempt % 2 === 0
          ? await f.exchange(issued.code, { client_secret: "wrong" }, ip)
          : await f.exchange(issued.code, {}, { ...ip, Authorization: f.basic() });
      expect(denied.status).toBe(attempt % 2 === 0 ? 400 : 401);
    }
    const secret = "current secret:+";
    const both = await f.exchange(issued.code, { client_secret: secret }, { ...ip, Authorization: f.basic() });
    expect(both.status).toBe(400);
    const blocked = await f.exchange(issued.code, { client_secret: secret }, ip);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(blocked.headers.has("WWW-Authenticate")).toBe(false);
    expect(f.protocolReports.at(-1)).toMatchObject({ reason: "client_auth_rate_limited" });
    const accepted = await f.exchange(issued.code, { client_secret: secret }, { "X-Forwarded-For": "192.0.2.11" });
    expect(accepted.status).toBe(200);
  } finally {
    await f.close();
  }
});

test("OIDC optional PKCE enforces the proof attached to each authorization code", async () => {
  const f = await setup({ confidential: true });
  try {
    await f.setClient((value) => {
      if (value.ssoConfig?.protocol !== ClientSsoProtocol.Oidc) throw new Error("Expected OIDC configuration");
      return { ...value, ssoConfig: { ...value.ssoConfig, pkceRequired: false } };
    });
    const parameters = f.parameters();
    parameters.delete("code_challenge");
    parameters.delete("code_challenge_method");
    async function authorizeWithoutPkce() {
      const response = await f.request(`/oidc/auth?${parameters}`);
      expect(response.status).toBe(303);
      return new URL(response.headers.get("Location")!).searchParams.get("code")!;
    }
    function exchangeWithoutVerifier(code: string) {
      return f.request("/oidc/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: f.basic() },
        body: new URLSearchParams({
          client_id: f.clientId,
          grant_type: "authorization_code",
          code,
          redirect_uri: "https://rp.example/callback",
        }),
      });
    }
    const withoutChallenge = await authorizeWithoutPkce();
    expect((await exchangeWithoutVerifier(withoutChallenge)).status).toBe(200);
    const unexpected = await f.exchange(await authorizeWithoutPkce());
    expect(unexpected.status).toBe(400);
    expect(await unexpected.json()).toMatchObject({ error: "invalid_grant" });

    const missing = await exchangeWithoutVerifier((await f.authorizeCode()).code);
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ error: "invalid_request" });
    const mismatch = await f.exchange((await f.authorizeCode()).code, { code_verifier: "x".repeat(43) });
    expect(mismatch.status).toBe(400);
    expect(await mismatch.json()).toMatchObject({ error: "invalid_grant" });
    expect((await f.exchange((await f.authorizeCode()).code)).status).toBe(200);
    const issuedBeforePolicyChange = await authorizeWithoutPkce();
    await f.setClient((value) => {
      if (value.ssoConfig?.protocol !== ClientSsoProtocol.Oidc) throw new Error("Expected OIDC configuration");
      return { ...value, ssoConfig: { ...value.ssoConfig, pkceRequired: true } };
    });
    const policyChange = await exchangeWithoutVerifier(issuedBeforePolicyChange);
    expect(policyChange.status).toBe(400);
    expect(await policyChange.json()).toMatchObject({ error: "invalid_grant" });
  } finally {
    await f.close();
  }
});

test.each([
  ["http://127.0.0.1/callback", "http://127.0.0.1:49213/callback"],
  ["http://[::1]/callback?flow=native", "http://[::1]:49213/callback?flow=native"],
  ["com.example.app:/callback", "com.example.app:/callback"],
])("OIDC Public native registration %s binds the Code to the requested URI", async (registered, redirectUri) => {
  const f = await setup();
  try {
    await f.setClient((value) => {
      if (value.ssoConfig?.protocol !== ClientSsoProtocol.Oidc) throw new Error("Expected OIDC configuration");
      return { ...value, ssoConfig: { ...value.ssoConfig, redirectUris: [registered] } };
    });
    const issued = await f.authorizeCode({ redirect_uri: redirectUri });
    const wrongRedirect = registered === redirectUri ? `${redirectUri}/other` : redirectUri.replace(":49213", ":49214");
    const rejected = await f.exchange(issued.code, { redirect_uri: wrongRedirect });
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({ error: "invalid_grant" });
    const next = await f.authorizeCode({ redirect_uri: redirectUri });
    const accepted = await f.exchange(next.code, { redirect_uri: redirectUri }, { Origin: "null" });
    expect(accepted.status).toBe(200);
    expect(accepted.headers.has("Access-Control-Allow-Origin")).toBe(false);
    const tokens: OidcTokenResponse = await accepted.json();
    const userInfo = await f.request("/oidc/me", {
      headers: { Authorization: `Bearer ${tokens.access_token}`, Origin: "null" },
    });
    expect(userInfo.status).toBe(200);
    expect(userInfo.headers.has("Access-Control-Allow-Origin")).toBe(false);
  } finally {
    await f.close();
  }
});

test("Confidential HTTP blocks Client plus IP after five failures without consuming Code or revoking, then recovers", async () => {
  const f = await setup({ confidential: true, clientAuthWindowSeconds: 2 });
  try {
    const issued = await f.authorizeCode();
    const before = await f.scope.inspect(issued.target);
    const ip = { "X-Forwarded-For": "192.0.2.10" };
    for (let attempt = 0; attempt < 5; attempt++) {
      const denied = await f.exchange(issued.code, {}, { ...ip, Authorization: f.basic("wrong") });
      expect(denied.status).toBe(401);
    }
    const blocked = await f.exchange(issued.code, {}, ip);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(blocked.headers.get("WWW-Authenticate")).toBeNull();
    expect(await blocked.json()).toEqual({
      error: "invalid_client",
      error_description: "Client authentication failed",
    });
    expect(f.protocolReports.at(-1)).toMatchObject({
      event: "oidc_protocol_error",
      errorCode: "invalid_client",
      reason: "client_auth_rate_limited",
      statusCode: 429,
    });
    const remaining = await f.oidcState.readCode(f.clientId, issued.code);
    const after = await f.scope.inspect(issued.target);
    expect(remaining).toEqual(issued.record);
    expect(after).toEqual(before);
    expect(f.reports).toEqual([]);
    const other = `other-${randomUUID()}`;
    f.addClient(other);
    const differentClient = await f.exchange(
      "malformed",
      { client_id: other },
      {
        ...ip,
        Authorization: `Basic ${Buffer.from(`${other}:${encodeURIComponent("current secret:+")}`).toString("base64")}`,
      },
    );
    expect(differentClient.status).toBe(400);
    const differentIp = await f.exchange("malformed", {}, { "X-Forwarded-For": "192.0.2.11" });
    expect(differentIp.status).toBe(400);
    const key = `${f.oidcState.namespace}:client-auth-failures:${createHash("sha256")
      .update(JSON.stringify([f.clientId, ip["X-Forwarded-For"]]))
      .digest("base64url")}`;
    await expireRedisKey(f.oidcState.redis, key, 2_000);
    const recovered = await f.exchange(issued.code, {}, ip);
    expect(recovered.status).toBe(200);
  } finally {
    await f.close();
  }
});

test("Confidential successful HTTP exchange clears the accumulated failures", async () => {
  const f = await setup({ confidential: true, clientAuthWindowSeconds: 60 });
  try {
    const ip = { "X-Forwarded-For": "192.0.2.20" };
    for (let round = 0; round < 2; round++) {
      const issued = await f.authorizeCode();
      for (let attempt = 0; attempt < 4; attempt++) {
        const denied = await f.exchange(issued.code, {}, { ...ip, Authorization: f.basic("wrong") });
        expect(denied.status).toBe(401);
      }
      const accepted = await f.exchange(issued.code, {}, ip);
      expect(accepted.status).toBe(200);
    }
  } finally {
    await f.close();
  }
});

test("OIDC HTTP associates safe protocol and exchange reports with request and trace identifiers", async () => {
  const f = await setup();
  try {
    const issued = await f.authorizeCode();
    const traceId = "1234567890abcdef1234567890abcdef";
    const response = await f.exchange(
      issued.code,
      { code_verifier: "wrong" },
      { "X-Request-Id": "oidc-exchange-failure", traceparent: `00-${traceId}-1234567890abcdef-01` },
    );
    expect(response.status).toBe(400);
    expect(response.headers.get("X-Request-Id")).toBe("oidc-exchange-failure");
    expect(f.reports).toEqual([
      expect.objectContaining({
        event: "oidc_exchange_failed",
        requestId: "oidc-exchange-failure",
        traceId,
        effect: { kind: "none" },
      }),
    ]);
    expect(f.protocolReports).toEqual([
      expect.objectContaining({
        event: "oidc_protocol_error",
        requestId: "oidc-exchange-failure",
        traceId,
        path: "/oidc/token",
      }),
    ]);
    expect(JSON.stringify([...f.reports, ...f.protocolReports])).not.toContain(issued.code);
    expect(JSON.stringify([...f.reports, ...f.protocolReports])).not.toContain("current secret");
  } finally {
    await f.close();
  }
});

test("live Client authentication failures are outside the OIDC artifact inventory and verifier", async () => {
  const f = await setup({ confidential: true, clientAuthWindowSeconds: 60 });
  try {
    const ip = { "X-Forwarded-For": "192.0.2.30" };
    for (let attempt = 0; attempt < 5; attempt++) {
      const failure = await f.exchange("", {}, { ...ip, Authorization: f.basic("wrong") });
      expect(failure.status).toBe(401);
      expect(await failure.json()).toMatchObject({ error: "invalid_client" });
      expect(f.protocolReports.at(-1)).not.toHaveProperty("reason");
    }
    const blocked = await f.exchange("", {}, ip);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(f.protocolReports.at(-1)).toMatchObject({ reason: "client_auth_rate_limited" });
    const inventory = createMaintenanceInventory(f.oidcState.redis, `${f.oidcState.namespace}:oidc:`);
    let cursor = "0";
    let matching = 0;
    let unknown = 0;
    do {
      const page = await inventory.inventory({ cursor });
      matching += page.matching;
      unknown += page.unknown;
      cursor = page.nextCursor;
    } while (cursor !== "0");
    expect({ matching, unknown }).toEqual({ matching: 0, unknown: 0 });
    const verified = await createMaintenanceVerifier(f.oidcState.redis, `${f.oidcState.namespace}:oidc:`).verify();
    expect(verified).toEqual({ matching: 0 });
    const stillBlocked = await f.exchange("", {}, ip);
    expect(stillBlocked.status).toBe(429);
    expect(f.protocolReports.at(-1)).toMatchObject({ reason: "client_auth_rate_limited" });
  } finally {
    await f.close();
  }
});

for (const trustProxy of [true, false]) {
  test(`Confidential limiter uses the real HTTP peer without trusted XFF (trustProxy=${trustProxy})`, async () => {
    const f = await setup({ confidential: true, clientAuthWindowSeconds: 60, trustProxy, listen: true });
    try {
      const issued = await f.authorizeCode();
      for (let attempt = 0; attempt < 5; attempt++) {
        const response = await f.exchange(
          issued.code,
          {},
          {
            Authorization: f.basic("wrong"),
            "X-Real-IP": `192.0.2.${attempt + 1}`,
            "CF-Connecting-IP": `198.51.100.${attempt + 1}`,
            ...(trustProxy ? {} : { "X-Forwarded-For": `203.0.113.${attempt + 1}` }),
          },
        );
        expect(response.status).toBe(401);
      }
      const denied = await f.exchange(
        issued.code,
        {},
        {
          "X-Real-IP": "192.0.2.200",
          "CF-Connecting-IP": "198.51.100.200",
          ...(trustProxy ? {} : { "X-Forwarded-For": "203.0.113.200" }),
        },
      );
      expect(denied.status).toBe(429);
      const remaining = await f.oidcState.readCode(f.clientId, issued.code);
      expect(remaining).toEqual(issued.record);
    } finally {
      await f.close();
    }
  });
}

test("Confidential HTTP clear failure compensates the prepared Access Token", async () => {
  const f = await setup({ confidential: true, clientAuthWindowSeconds: 60 });
  try {
    const first = await f.authorizeCode();
    const firstResponse = await f.exchange(first.code);
    expect(firstResponse.status).toBe(200);
    const firstToken: OidcTokenResponse = await firstResponse.json();
    const pending = await f.authorizeCode();
    expect(pending.record.clientSessionId).toBe(first.record.clientSessionId);
    const otherRoot = await f.login();
    const otherCode = await f.authorizeCode();
    const otherResponse = await f.exchange(otherCode.code);
    expect(otherResponse.status).toBe(200);
    const otherToken: OidcTokenResponse = await otherResponse.json();
    const badSecret = await f.exchange(pending.code, {}, { Authorization: f.basic("wrong") });
    expect(badSecret.status).toBe(401);
    const traceId = "1234567890abcdef1234567890abcdef";
    f.oidcState.failNext("clientAuthClear");
    const failed = await f.exchange(
      pending.code,
      {},
      { "X-Request-Id": "clear-failed-request", traceparent: `00-${traceId}-1234567890abcdef-01` },
    );
    expect(failed.status).toBe(503);
    expect(failed.headers.get("X-Request-Id")).toBe("clear-failed-request");
    const failureBody = await failed.json();
    expect(failureBody.error).toBe("temporarily_unavailable");
    expect(failureBody).not.toHaveProperty("access_token");
    const prepared = f.preparedAccessTokens.at(-1);
    if (!prepared) throw new Error("Expected prepared Access Token");
    expect(prepared).not.toBe(firstToken.access_token);
    expect(prepared).not.toBe(otherToken.access_token);
    expect(await f.oidcState.readToken(prepared)).toBeNull();
    const consumed = await f.oidcState.readCode(f.clientId, pending.code);
    const original = await f.scope.inspect(pending.target);
    expect(consumed).toBeNull();
    expect(original.record?.state).toBe("active");
    const denied = await f.userInfo(prepared);
    expect(denied.status).toBe(401);
    expect(await denied.json()).toMatchObject({ error: "invalid_token" });
    expect((await f.userInfo(firstToken.access_token)).status).toBe(200);
    expect((await f.userInfo(otherToken.access_token)).status).toBe(200);
    const root = await f.operations.run((operation) => f.kernel.forOperation(operation).resolveUserSession(otherRoot));
    expect(root.status).toBe("resolved");
    expect(f.reports).toContainEqual(
      expect.objectContaining({
        event: "oidc_exchange_failed",
        requestId: "clear-failed-request",
        traceId,
        failure: "state_unknown",
        consumption: "consumed",
        effect: { kind: "token_compensated", status: "removed" },
      }),
    );
    expect(f.protocolReports).toContainEqual(
      expect.objectContaining({
        event: "oidc_server_error",
        requestId: "clear-failed-request",
        traceId,
        statusCode: 503,
      }),
    );
    expect(JSON.stringify(f.reports)).not.toContain(prepared);
  } finally {
    await f.close();
  }
});
