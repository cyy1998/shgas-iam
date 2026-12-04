import { beforeAll, beforeEach, expect, test } from "bun:test";
import { createClientSecretAuthenticator } from "@backend/identity/client-snapshot/credentials";
import type { OidcAuthorizationResult } from "@backend/protocols/oidc/authorization";
import { OidcExchangeFailure, OidcProtocolError } from "@backend/protocols/oidc/errors";
import { createOidcLogout } from "@backend/protocols/oidc/logout";
import { createOidcSigningKeys } from "@backend/protocols/oidc/signing";
import { digest, statePrefix } from "@backend/protocols/oidc/state";
import { signingKeys } from "@backend/protocols/oidc/testing";
import { codeVerifier, issuer, oidcClients, redirectUri } from "@backend/protocols/oidc/testing/authorization";
import { createOidcTokens } from "@backend/protocols/oidc/tokens";
import { ClientStatus } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { useExclusiveRedisTestHarness } from "@iam/test-support/bun-redis";
import { waitForCondition } from "@iam/test-support/external-test-resources";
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

function tokenFixture() {
  const tokens = createOidcTokens({
    kernel: f.kernel,
    redis: f.state.redis,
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
  });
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
  });
});

test("a well-formed but mismatched PKCE verifier burns the Code without delivering a Token", async () => {
  const code = issuedCode(await f.authorize(clientId));
  const rejection = await captureRejection(tokenFixture().exchange(code, "b".repeat(43)));
  expect(rejection).toBeInstanceOf(OidcExchangeFailure);
  expect(rejection).toMatchObject({
    consumption: "consumed",
    failure: { errorCode: "invalid_grant" },
    revocation: { status: "terminated" },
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
  const { token, observation } = await tokens.resolve(received.access_token);
  expect(token.expiresAt).toBe(observation.clientSession.expiresAt);
  expect(received.expires_in).toBe(Math.floor((token.expiresAt - token.issuedAt) / 1000));
  expect(received.expires_in).toBeGreaterThan(0);

  const key = `${statePrefix(f.state.namespace)}token:${digest(received.access_token)}`;
  const redis = f.state.redis;
  expect(await redis.pexpiretime(key)).toBe(token.expiresAt);
  expect(await redis.pexpire(key, 5)).toBe(1);
  await waitForCondition(async () => (await redis.pttl(key)) === -2, { description: "OIDC Token expiry" });
  const rejection = await captureRejection(tokens.resolve(received.access_token));
  expect(rejection).toBeInstanceOf(OidcProtocolError);
  expect(rejection).toMatchObject({ errorCode: "invalid_grant" });
});

test("logout during Client Maintenance consumes confirmation and terminates the current root", async () => {
  const logout = createOidcLogout({
    kernel: f.kernel,
    clients: oidcClients(ClientStatus.Maintenance),
    redis: f.state.redis,
    namespace: f.state.namespace,
    verification: signing,
    confirmationTtlSeconds: 60,
  });
  const globalSessionToken = f.root.bearer;
  const confirmation = await f.operations.run((operation) =>
    logout.forOperation(operation, issuer).begin(new URLSearchParams({ client_id: clientId }), { globalSessionToken }),
  );
  expect(confirmation.autoSubmit).toBe(false);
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
