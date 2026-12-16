import { beforeAll, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { createClientSecretAuthenticator } from "@backend/identity/client-snapshot";
import { accessTokens, refreshTokenFamilies } from "@backend/platform/db/schema/public";
import { hashFixedWindowKeyParts } from "@backend/platform/runtime/redis/fixed-window-counter";
import type { OidcAuthorizationResult, OidcTokenOptions, OidcTokenResponse } from "@backend/protocols/oidc/sso";
import {
  createOidcLogout,
  createOidcSigningKeys,
  createOidcTokens,
  OidcExchangeFailure,
  OidcProtocolError,
  OidcStateUnavailableError,
} from "@backend/protocols/oidc/sso";
import { signingKeys } from "@backend/protocols/oidc/testing";
import { codeVerifier, issuer, oidcClients, redirectUri } from "@backend/protocols/oidc/testing/authorization";
import { ClientSsoProtocol, ClientStatus, OidcClientType, OidcTokenEndpointAuthMethod } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { useExclusiveRedisTestHarness } from "@iam/test-support/bun-redis";
import { eq } from "drizzle-orm";
import { createOidcProtocolFixture } from "./oidc-protocol.fixture";

const clientId = "rp";
const harness = useExclusiveRedisTestHarness();
let signing: ReturnType<typeof createOidcSigningKeys>;
let f: Awaited<ReturnType<typeof createOidcProtocolFixture>>;
beforeAll(() => {
  signing = createOidcSigningKeys({ currentJwkJson: signingKeys() });
});
beforeEach(async () => {
  f = await createOidcProtocolFixture(harness());
});

function issuedCode(result: OidcAuthorizationResult) {
  if (result.kind !== "response" || !("code" in result.response.parameters)) throw new Error("Expected a Code");
  return result.response.parameters.code;
}

function tokenOwner(
  overrides: Partial<
    Pick<OidcTokenOptions, "clients" | "credentials" | "redis" | "clientAuthRateLimit" | "refreshTokenGraceWindowMs">
  > = {},
) {
  return createOidcTokens({
    db: f.db,
    kernel: f.kernel,
    redis: f.state.adapter,
    namespace: f.state.namespace,
    tokenTtlSeconds: 180,
    clients: oidcClients(),
    credentials: createClientSecretAuthenticator({
      async acquire() {
        throw new Error("Public client must not read a Secret");
      },
    }),
    subjectFacts: {
      async read() {
        throw new Error("openid does not require Subject Facts");
      },
    },
    signing,
    ...overrides,
  });
}

function tokenFixture() {
  const tokens = tokenOwner();
  return {
    exchange: (code: string, verifier = codeVerifier) =>
      f.operations.run((operation) =>
        tokens.forOperation(operation, issuer).exchange(
          {
            clientId,
            authentication: "none",
            code,
            grantType: "authorization_code",
            redirectUri,
            codeVerifier: verifier,
          },
          (result) => result,
        ),
      ),
    resolve: (bearer: string) =>
      f.operations.run((operation) => tokens.forOperation(operation, issuer).resolveAccessToken(bearer)),
  };
}

const clientIp = "192.0.2.10";
const clientSecret = "current-secret";

function confidentialTokens(
  authentication: Exclude<
    OidcTokenEndpointAuthMethod,
    OidcTokenEndpointAuthMethod.None
  > = OidcTokenEndpointAuthMethod.ClientSecretBasic,
  refreshEnabled = false,
  refreshTokenGraceWindowMs?: number,
) {
  let status: ClientStatus = ClientStatus.Enable;
  const acquire = mock(async (requestedClientId: string) => {
    const snapshot = await oidcClients(status).acquire(requestedClientId);
    if (snapshot.kind !== "present" || snapshot.value.ssoConfig?.protocol !== ClientSsoProtocol.Oidc) {
      throw new Error("Expected an OIDC Client");
    }
    return {
      kind: "present" as const,
      value: {
        ...snapshot.value,
        ssoConfig: {
          ...snapshot.value.ssoConfig,
          clientType: OidcClientType.Confidential,
          tokenEndpointAuthMethod: authentication,
          refreshToken: { enabled: refreshEnabled },
        },
      },
    };
  });
  const authenticate = mock(async (clientCode: string, secret: string) =>
    secret === clientSecret
      ? { clientCode, credentialId: "b0000000-0000-4000-8000-000000000000", updatedAt: new Date().toISOString() }
      : null,
  );
  const evalRedis = mock(f.state.adapter.eval);
  const tokens = tokenOwner({
    clients: { acquire },
    credentials: { authenticate },
    redis: { eval: evalRedis },
    clientAuthRateLimit: { limit: 2, windowSeconds: 60 },
    ...(refreshTokenGraceWindowMs === undefined ? {} : { refreshTokenGraceWindowMs }),
  });
  const key = `${f.state.namespace}:client-auth-failures:${hashFixedWindowKeyParts(clientId, clientIp)}`;
  return {
    key,
    acquire,
    authenticate,
    evalRedis,
    setStatus(value: ClientStatus) {
      status = value;
    },
    failures: () => f.state.redis.get(key),
    exchange: (
      {
        code,
        ...input
      }: {
        clientSecret?: string;
        code?: string;
        grantType?: string;
        invalidParameters?: boolean;
        refreshToken?: string;
      },
      deliver: (value: OidcTokenResponse) => OidcTokenResponse | Promise<OidcTokenResponse> = (value) => value,
    ) =>
      f.operations.run((operation) =>
        tokens.forOperation(operation, issuer).exchange(
          {
            clientId,
            clientIp,
            authentication,
            clientSecret,
            grantType: "authorization_code",
            ...(code === undefined ? {} : { code, redirectUri, codeVerifier }),
            ...input,
          },
          deliver,
        ),
      ),
  };
}

test.each([OidcTokenEndpointAuthMethod.ClientSecretBasic, OidcTokenEndpointAuthMethod.ClientSecretPost] as const)(
  "%s checks Redis before authentication and clears failures after delivery",
  async (authentication) => {
    const tokens = confidentialTokens(authentication);
    const code = issuedCode(await f.authorize(clientId));
    const input = { code, invalidParameters: true };
    const events: string[] = [];
    f.state.afterNext("clientAuthCheck", async () => {
      expect(tokens.acquire).not.toHaveBeenCalled();
      expect(tokens.authenticate).not.toHaveBeenCalled();
      events.push("checked");
      f.state.beforeNext("clientAuthRecord", async () => {
        expect(tokens.authenticate).toHaveBeenCalledWith(clientId, "wrong");
        events.push("recorded");
      });
    });
    tokens.setStatus(ClientStatus.Maintenance);
    const denied = await captureRejection(tokens.exchange({ ...input, clientSecret: "wrong" }));
    expect(denied).toBeInstanceOf(OidcProtocolError);
    expect(denied).toMatchObject({
      errorCode: "invalid_client",
      status: authentication === OidcTokenEndpointAuthMethod.ClientSecretBasic ? 401 : 400,
    });
    expect(events).toEqual(["checked", "recorded"]);
    expect(await tokens.failures()).toBe("1");

    const maintenance = await captureRejection(tokens.exchange(input));
    expect(maintenance).toMatchObject({ errorCode: "temporarily_unavailable", status: 503 });
    tokens.setStatus(ClientStatus.Disable);
    const disabled = await captureRejection(tokens.exchange(input));
    expect(disabled).toMatchObject({ errorCode: "unauthorized_client", status: 400 });
    tokens.setStatus(ClientStatus.Enable);
    const invalid = await captureRejection(tokens.exchange(input));
    expect(invalid).toMatchObject({ errorCode: "invalid_request", status: 400 });
    expect(await tokens.failures()).toBe("1");
    expect(await f.state.readCode(clientId, code)).not.toBeNull();

    const delivered = await tokens.exchange({ code }, async (value) => {
      expect(await tokens.failures()).toBe("1");
      expect(await f.state.readToken(value.access_token)).toBeNull();
      return value;
    });
    expect(delivered.token_type).toBe("Bearer");
    expect(await tokens.failures()).toBeNull();
  },
);

test("the same Redis limit blocks code and refresh exchanges before looking up any Client or grant", async () => {
  const tokens = confidentialTokens();
  const code = issuedCode(await f.authorize(clientId));
  for (const input of [
    { code, clientSecret: "wrong" },
    { grantType: "refresh_token", refreshToken: `or_${"r".repeat(43)}`, clientSecret: "wrong" },
  ]) {
    const denied = await captureRejection(tokens.exchange(input));
    expect(denied).toMatchObject({ errorCode: "invalid_client", status: 401 });
  }
  expect(await tokens.failures()).toBe("2");
  tokens.evalRedis.mockClear();
  tokens.acquire.mockClear();
  tokens.authenticate.mockClear();
  for (const grantType of ["authorization_code", "refresh_token"]) {
    const blocked = await captureRejection(tokens.exchange({ code, grantType, refreshToken: `or_${"r".repeat(43)}` }));
    expect(blocked).toBeInstanceOf(OidcProtocolError);
    expect(blocked).toMatchObject({
      errorCode: "temporarily_unavailable",
      reason: "client_auth_rate_limited",
      status: 429,
      retryAfterSeconds: expect.any(Number),
    });
  }
  expect(tokens.acquire).not.toHaveBeenCalled();
  expect(tokens.authenticate).not.toHaveBeenCalled();
  expect(tokens.evalRedis.mock.calls.map(([, , key]) => key)).toEqual([tokens.key, tokens.key]);
  expect(await tokens.failures()).toBe("2");
  expect(await f.state.readCode(clientId, code)).not.toBeNull();
});

test.each(["acquire", "authenticate"] as const)(
  "Client %s storage failure does not count against the Redis limit",
  async (port) => {
    const tokens = confidentialTokens();
    const unavailable = new Error("Client store unavailable");
    tokens[port].mockRejectedValueOnce(unavailable);
    expect(await captureRejection(tokens.exchange({ invalidParameters: true }))).toBe(unavailable);
    expect(await tokens.failures()).toBeNull();
  },
);

test.each(["clientAuthCheck", "clientAuthRecord"] as const)(
  "Redis %s outage stops the exchange before Code consumption",
  async (action) => {
    const tokens = confidentialTokens();
    const code = issuedCode(await f.authorize(clientId));
    f.state.failNext(action);
    const failure = await captureRejection(tokens.exchange({ code, clientSecret: "wrong" }));
    expect(failure).toBeInstanceOf(OidcStateUnavailableError);
    expect(failure).toMatchObject({ outcome: "unknown" });
    const authenticationAttempts = action === "clientAuthCheck" ? 0 : 1;
    expect(tokens.acquire).toHaveBeenCalledTimes(authenticationAttempts);
    expect(tokens.authenticate).toHaveBeenCalledTimes(authenticationAttempts);
    expect(await tokens.failures()).toBeNull();
    expect(await f.state.readCode(clientId, code)).not.toBeNull();
  },
);

test.each([false, true])(
  "Redis clientAuthClear outage compensates delivery (refresh enabled: %s)",
  async (refreshEnabled) => {
    const tokens = confidentialTokens(OidcTokenEndpointAuthMethod.ClientSecretBasic, refreshEnabled);
    const earlier = await tokens.exchange({ code: issuedCode(await f.authorize(clientId)) });
    const code = issuedCode(await f.authorize(clientId));
    expect(await captureRejection(tokens.exchange({ code, clientSecret: "wrong" }))).toMatchObject({
      errorCode: "invalid_client",
    });
    f.state.failNext("clientAuthClear");
    let prepared: OidcTokenResponse | undefined;
    const failure = await captureRejection(
      tokens.exchange({ code }, async (value) => {
        prepared = value;
        expect(await f.state.readToken(value.access_token)).toBeNull();
        expect(await tokens.failures()).toBe("1");
        return value;
      }),
    );
    expect(failure).toBeInstanceOf(OidcExchangeFailure);
    expect(failure).toMatchObject({
      failureCode: "state_unknown",
      consumption: "consumed",
      effect: refreshEnabled
        ? { kind: "refresh_family_compensated", status: "removed", familyStatus: "revoked" }
        : { kind: "token_compensated", status: "removed" },
    });
    if (!prepared) throw new Error("Expected prepared tokens");
    expect(await f.state.readCode(clientId, code)).toBeNull();
    expect(await f.state.readToken(prepared.access_token)).toBeNull();
    expect(await f.state.readToken(earlier.access_token)).not.toBeNull();
    if (refreshEnabled) {
      if (!prepared.refresh_token) throw new Error("Expected a prepared Refresh Token");
      const refresh = await captureRejection(
        tokens.exchange({ grantType: "refresh_token", refreshToken: prepared.refresh_token }),
      );
      expect(refresh).toMatchObject({ errorCode: "invalid_grant" });
    }
  },
);

test("a damaged grace payload is reported as corrupt with the original cause", async () => {
  const tokens = confidentialTokens(OidcTokenEndpointAuthMethod.ClientSecretBasic, true);
  const initial = await tokens.exchange({ code: issuedCode(await f.authorize(clientId)) });
  if (!initial.refresh_token) throw new Error("Expected an initial Refresh Token");
  const request = { grantType: "refresh_token" as const, refreshToken: initial.refresh_token };
  const rotated = await tokens.exchange(request);
  await f.db.update(refreshTokenFamilies).set({ graceSealedPayload: "invalid" });
  const failure = await captureRejection(tokens.exchange(request));
  expect(failure).toMatchObject({
    failureCode: "state_corrupt",
    failure: { outcome: "corrupt", cause: expect.any(Error) },
  });
  expect(await f.state.readToken(rotated.access_token)).not.toBeNull();
});

test("OIDC uses the PostgreSQL clock across authorization and exchange", async () => {
  const now = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(now - 3_600_000);
  try {
    const code = issuedCode(await f.authorize(clientId));
    clock.mockReturnValue(now + 3_600_000);
    const result = await tokenFixture().exchange(code);
    const stored = await f.state.readToken(result.access_token);
    if (!stored) throw new Error("Expected a live Access Token");
    expect(result.expires_in).toBeGreaterThan(0);
    expect(result.expires_in).toBe(Math.floor((stored.expiresAt - stored.issuedAt) / 1000));
  } finally {
    clock.mockRestore();
  }
});

test("refresh rotation and grace delivery each clear the shared Redis failure count", async () => {
  const tokens = confidentialTokens(OidcTokenEndpointAuthMethod.ClientSecretBasic, true);
  const initial = await tokens.exchange({ code: issuedCode(await f.authorize(clientId)) });
  if (!initial.refresh_token) throw new Error("Expected an initial Refresh Token");

  expect(await captureRejection(tokens.exchange({ clientSecret: "wrong" }))).toMatchObject({
    errorCode: "invalid_client",
    status: 401,
  });
  expect(await tokens.failures()).toBe("1");
  const rotated = await tokens.exchange({ grantType: "refresh_token", refreshToken: initial.refresh_token });
  expect(rotated.refresh_token).toBeDefined();
  expect(rotated.refresh_token).not.toBe(initial.refresh_token);
  expect(await tokens.failures()).toBeNull();

  expect(
    await captureRejection(
      tokens.exchange({ grantType: "refresh_token", refreshToken: initial.refresh_token, clientSecret: "wrong" }),
    ),
  ).toMatchObject({ errorCode: "invalid_client", status: 401 });
  expect(await tokens.failures()).toBe("1");
  const grace = await tokens.exchange({ grantType: "refresh_token", refreshToken: initial.refresh_token });
  expect(grace).toEqual(rotated);
  expect(await tokens.failures()).toBeNull();
});

test("Redis clientAuthClear outage during zero-grace refresh compensates access and refresh tokens", async () => {
  const tokens = confidentialTokens(OidcTokenEndpointAuthMethod.ClientSecretBasic, true, 0);
  const initial = await tokens.exchange({ code: issuedCode(await f.authorize(clientId)) });
  if (!initial.refresh_token) throw new Error("Expected an initial Refresh Token");

  expect(
    await captureRejection(
      tokens.exchange({ grantType: "refresh_token", refreshToken: initial.refresh_token, clientSecret: "wrong" }),
    ),
  ).toMatchObject({ errorCode: "invalid_client", status: 401 });
  expect(await tokens.failures()).toBe("1");

  f.state.failNext("clientAuthClear");
  let prepared: OidcTokenResponse | undefined;
  const failure = await captureRejection(
    tokens.exchange({ grantType: "refresh_token", refreshToken: initial.refresh_token }, async (value) => {
      prepared = value;
      expect(await f.state.readToken(value.access_token)).not.toBeNull();
      return value;
    }),
  );
  expect(failure).toBeInstanceOf(OidcExchangeFailure);
  expect(failure).toMatchObject({
    failureCode: "state_unknown",
    consumption: "consumed",
    effect: { kind: "refresh_family_compensated", status: "revoked", familyStatus: "revoked" },
  });
  if (!prepared?.refresh_token) throw new Error("Expected prepared refresh credentials");
  expect(await f.state.readToken(prepared.access_token)).toBeNull();
  const followUp = await captureRejection(
    tokens.exchange({ grantType: "refresh_token", refreshToken: prepared.refresh_token }),
  );
  expect(followUp).toMatchObject({ errorCode: "invalid_grant" });
  expect(await tokens.failures()).toBe("1");
});

test("exchanges a Code with S256 once and rejects replay of the same grant", async () => {
  const code = issuedCode(await f.authorize(clientId));
  const tokens = tokenFixture();
  const received = await tokens.exchange(code);
  expect(received).toMatchObject({ token_type: "Bearer", scope: "openid" });
  const replay = await captureRejection(tokens.exchange(code));
  expect(replay).toBeInstanceOf(OidcExchangeFailure);
  expect(replay).toMatchObject({
    consumption: "missing",
    failure: { errorCode: "invalid_grant" },
    effect: { kind: "replay_token_revoked", status: "removed" },
  });
});

test("a well-formed but mismatched PKCE verifier burns the Code without delivering a Token", async () => {
  const code = issuedCode(await f.authorize(clientId));
  const rejection = await captureRejection(tokenFixture().exchange(code, "b".repeat(43)));
  expect(rejection).toBeInstanceOf(OidcExchangeFailure);
  expect(rejection).toMatchObject({
    consumption: "consumed",
    failure: { errorCode: "invalid_grant" },
    effect: { kind: "none" },
  });
  expect(await f.state.readCode(clientId, code)).toBeNull();
  expect(await f.state.tokens()).toEqual([]);
});

test("a browser-bound continuation resumes once and returns its original state", async () => {
  const login = await f.authorize(clientId, false);
  if (login.kind !== "login") throw new Error("Expected a continuation");
  const resume = (browserBinding: string) =>
    f.operations.run((operation) =>
      f.oidc
        .forOperation(operation, issuer)
        .resume(login.handle, { browserBinding, globalSessionToken: f.root.bearer }),
    );
  const mismatch = await captureRejection(resume("different-browser"));
  expect(mismatch).toBeInstanceOf(OidcProtocolError);
  expect(mismatch).toMatchObject({ errorCode: "invalid_request" });
  const resumed = await Promise.allSettled([resume(login.browserBinding), resume(login.browserBinding)]);
  const rejected = resumed.filter((result) => result.status === "rejected");
  expect(rejected).toHaveLength(1);
  for (const { reason } of rejected) {
    expect(reason).toBeInstanceOf(OidcProtocolError);
    expect(reason).toMatchObject({ errorCode: "invalid_request" });
  }
  const grants = resumed.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
  expect(grants).toMatchObject([
    { kind: "response", response: { redirectUri, parameters: { iss: issuer, state: "original-state" } } },
  ]);
  expect(await f.state.readContinuation(login.handle, login.browserBinding)).toBeNull();
});

test("Token expiry is clipped to its ClientSession and enforced by Redis", async () => {
  const code = issuedCode(await f.authorize(clientId));
  const tokens = tokenFixture();
  const received = await tokens.exchange(code);
  const { observation } = await tokens.resolve(received.access_token);
  const token = await f.state.readToken(received.access_token);
  if (!token) throw new Error("missing access token");
  expect(token.expiresAt).toBe(observation.clientSession.expiresAt);
  expect(received.expires_in).toBe(Math.floor((token.expiresAt - token.issuedAt) / 1000));
  expect(received.expires_in).toBeGreaterThan(0);

  await f.db
    .update(accessTokens)
    .set({ issuedAt: new Date(Date.now() - 5000), expiresAt: new Date(Date.now() - 1000) })
    .where(eq(accessTokens.tokenId, token.id));
  const rejection = await captureRejection(tokens.resolve(received.access_token));
  expect(rejection).toBeInstanceOf(OidcProtocolError);
  expect(rejection).toMatchObject({ errorCode: "invalid_grant" });
});

test("logout during Client Maintenance consumes confirmation and terminates the current root", async () => {
  const logout = createOidcLogout({
    db: f.db,
    kernel: f.kernel,
    clients: oidcClients(ClientStatus.Maintenance),
    verification: signing,
    confirmationTtlSeconds: 60,
  });
  const globalSessionToken = f.root.bearer;
  const confirmation = await f.operations.run((operation) =>
    logout.forOperation(operation, issuer).begin(new URLSearchParams({ client_id: clientId }), { globalSessionToken }),
  );
  expect(confirmation.kind).toBe("confirm");
  if (confirmation.kind !== "confirm") throw new Error("Expected logout confirmation");
  const confirm = (xsrf: string) =>
    f.operations.run((operation) =>
      logout.forOperation(operation, issuer).confirm(new URLSearchParams({ xsrf, logout: "yes" }), {
        handle: confirmation.handle,
        binding: confirmation.binding,
        globalSessionToken,
      }),
    );
  const wrongCsrf = await captureRejection(confirm("a".repeat(43)));
  expect(wrongCsrf).toMatchObject({ errorCode: "invalid_request" });
  expect(await confirm(confirmation.xsrf)).toMatchObject({
    clearGlobalSessionCookie: true,
    effect: { choice: "confirm", revocation: { status: "terminated" } },
  });
  const replay = await captureRejection(confirm(confirmation.xsrf));
  expect(replay).toMatchObject({ errorCode: "invalid_request" });
});
