import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import { createCodeExchange } from "@backend/identity/refresh-token-family";
import { authorizationCodes } from "@backend/platform/db/schema/public";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { createOidcAuthorizationCore } from "@backend/protocols/oidc/authorization";
import { createOidcLogoutCore } from "@backend/protocols/oidc/logout";
import { createOidcLogoutState } from "@backend/protocols/oidc/logout-state";
import type { OidcProtocolStores } from "@backend/protocols/oidc/ports";
import { createOidcRefreshTokenState } from "@backend/protocols/oidc/refresh-token-state";
import { createOidcSigningKeys } from "@backend/protocols/oidc/signing";
import { createOidcState } from "@backend/protocols/oidc/state";
import {
  authorizationParameters,
  codeVerifier,
  issuer,
  oidcClients,
  redirectUri,
} from "@backend/protocols/oidc/testing/authorization";
import { signingKeys } from "@backend/protocols/oidc/testing/signing";
import { createOidcTokensCore } from "@backend/protocols/oidc/tokens";
import { createOidcUserInfo } from "@backend/protocols/oidc/userinfo";
import { ClientSsoProtocol, OidcScope } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { clientAuthRateLimiter, login, unexpected } from "../../login";

const pg = useDrizzlePostgresTestHarness();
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
  const { db, kernel, run, globalSessionToken, subjectIdentifier, subjectFacts } = await login(pg().db);
  const stores: OidcProtocolStores = {
    codes: createOidcState(db),
    exchange: createCodeExchange(db, () => new Error("Exchange unavailable")),
    refreshTokens: createOidcRefreshTokenState(db),
    clientAuthRateLimiter,
    logout: createOidcLogoutState(db),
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
    const code = result.response.parameters.code;
    expect(code).toMatch(/^ac_[A-Za-z0-9_-]{43}$/u);
    const rows = await db.select().from(authorizationCodes);
    const expected = createHash("sha256").update(code).digest();
    expect(rows.some((row) => row.codeDigest.equals(expected))).toBe(true);
    expect(JSON.stringify(rows)).not.toContain(code.slice(3));
    return code;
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

  const hint = rotated.id_token;
  if (!hint) throw new Error("Expected ID Token for openid");
  const confirmation = await run((op) =>
    logout
      .forOperation(op, issuer)
      .begin(new URLSearchParams({ id_token_hint: hint, client_id: "rp" }), { globalSessionToken }),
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
