import { expect, test } from "bun:test";
import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import { ClientSsoProtocol, OidcScope } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { clientAuthRateLimiter, login, memoryCodes, memoryTokens, unexpected } from "../../__tests__/memory";
import { createOidcAuthorizationCore } from "../authorization";
import { createOidcLogoutCore } from "../logout";
import type { OidcProtocolStores } from "../ports";
import { createOidcSigningKeys } from "../signing";
import { authorizationParameters, codeVerifier, issuer, oidcClients, redirectUri } from "../testing/authorization";
import { signingKeys } from "../testing/signing";
import {
  type OidcRefreshMetadata,
  type OidcTokenRecord,
  refreshMetadataSchema,
  tokenRecordSchema,
} from "../token-record";
import { createOidcTokensCore } from "../tokens";
import { createOidcUserInfo } from "../userinfo";
import { digest, type OidcCodeRecord, type OidcLogoutRecord, type OidcTokenResponse, randomHandle } from "../wire";

function memoryLogout(): OidcProtocolStores["logout"] {
  const pending = new Map<string, OidcLogoutRecord>();
  return {
    async save(input, binding, ttl) {
      const handle = randomHandle();
      const xsrf = randomHandle();
      pending.set(handle, {
        ...input,
        version: 1,
        browserDigest: digest(binding),
        csrfDigest: digest(xsrf),
        expiresAt: Date.now() + ttl * 1000,
      });
      return { handle, xsrf };
    },
    async read(handle, binding, xsrf) {
      const value = pending.get(handle);
      if (!value || value.browserDigest !== digest(binding) || value.csrfDigest !== digest(xsrf)) return null;
      return { value, raw: JSON.stringify(value) };
    },
    async consume(handle, raw) {
      return JSON.stringify(pending.get(handle)) === raw && pending.delete(handle);
    },
  };
}

const clients: ClientSnapshotReader = {
  async acquire(clientId) {
    const snapshot = await oidcClients().acquire(clientId);
    if (snapshot.kind !== "present" || snapshot.value.ssoConfig?.protocol !== ClientSsoProtocol.Oidc)
      return unexpected();
    const config = snapshot.value.ssoConfig;
    config.allowedScopes = [OidcScope.OpenId, OidcScope.Profile];
    config.refreshToken = { enabled: true };
    return snapshot;
  },
};

test("OIDC validates PKCE, rotates refresh tokens, projects userinfo and confirms logout once", async () => {
  const { kernel, run, globalSessionToken, subjectIdentifier, subjectFacts } = await login();
  const stores: OidcProtocolStores = {
    codes: { ...memoryCodes<OidcCodeRecord>((code) => code.clientId, issuer), updateCompletion: unexpected },
    ...memoryTokens<OidcTokenRecord, OidcTokenResponse & { refresh_token: string }, OidcRefreshMetadata>(
      "or_",
      tokenRecordSchema.parse,
      refreshMetadataSchema.parse,
    ),
    clientAuthRateLimiter,
    logout: memoryLogout(),
  };
  const signing = createOidcSigningKeys({ currentJwkJson: signingKeys() });
  const authorization = createOidcAuthorizationCore(
    {
      kernel,
      clients,
      codeTtlSeconds: 30,
      continuationTtlSeconds: 60,
      admission: { evaluate: unexpected },
    },
    stores.codes,
  );
  const tokens = createOidcTokensCore(
    {
      kernel,
      clients,
      credentials: { authenticate: unexpected },
      signing,
      subjectFacts,
      tokenTtlSeconds: 300,
      refreshTokenGraceWindowMs: 0,
    },
    stores,
  );
  const userInfo = createOidcUserInfo({ tokens, subjectFacts });
  const logout = createOidcLogoutCore(
    { kernel, clients, confirmationTtlSeconds: 60, verification: signing },
    stores.logout,
  );

  async function authorize() {
    const parameters = authorizationParameters("rp");
    parameters.set("scope", "openid profile");
    const result = await run((op) =>
      authorization.forOperation(op, issuer).authorize(parameters, { globalSessionToken }),
    );
    if (result.kind !== "response" || !("code" in result.response.parameters)) throw new Error("Expected code");
    expect(result.response.parameters.state).toBe("original-state");
    return result.response.parameters.code;
  }
  const client = { clientId: "rp", authentication: "none" as const };
  const exchange = (code: string, verifier: string) =>
    run((op) =>
      tokens
        .forOperation(op, issuer)
        .exchange(
          { ...client, grantType: "authorization_code", code, codeVerifier: verifier, redirectUri },
          (result) => result,
        ),
    );
  const read = (bearer: string) => run((op) => userInfo.forOperation(op, issuer).read(bearer));
  expect(await captureRejection(exchange(await authorize(), "wrong-verifier".repeat(4)))).toMatchObject({
    failureCode: "invalid_grant",
    consumption: "consumed",
  });
  const issued = await exchange(await authorize(), codeVerifier);
  expect(issued).toMatchObject({ token_type: "Bearer", scope: "openid profile" });
  expect(issued.refresh_token).toBeString();
  const rotated = await run((op) =>
    tokens
      .forOperation(op, issuer)
      .exchange({ ...client, grantType: "refresh_token", refreshToken: issued.refresh_token }, (result) => result),
  );
  expect(rotated.access_token).not.toBe(issued.access_token);
  expect(rotated.refresh_token).toEqual(expect.any(String));
  expect(rotated.refresh_token).not.toBe(issued.refresh_token);
  expect(await read(rotated.access_token)).toMatchObject({
    sub: subjectIdentifier,
    preferred_username: "mei",
    name: "梅",
  });

  const confirmation = await run((op) =>
    logout
      .forOperation(op, issuer)
      .begin(new URLSearchParams({ id_token_hint: rotated.id_token, client_id: "rp" }), { globalSessionToken }),
  );
  if (confirmation.kind !== "confirm") throw new Error("Expected logout confirmation");
  const { handle, binding, xsrf } = confirmation;
  const confirm = () =>
    run((op) =>
      logout
        .forOperation(op, issuer)
        .confirm(new URLSearchParams({ xsrf, logout: "yes" }), { handle, binding, globalSessionToken }),
    );
  expect(await confirm()).toMatchObject({
    clearGlobalSessionCookie: true,
    effect: { choice: "confirm", revocation: { status: "terminated" } },
  });
  expect(await captureRejection(confirm())).toMatchObject({ errorCode: "invalid_request" });
  expect(await captureRejection(read(rotated.access_token))).toMatchObject({ errorCode: "invalid_token" });
});
