import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createClientAdmin, createClientRepository } from "@backend/directory/client/admin";
import { createBackchannelLogoutDispatcher } from "@backend/identity/backchannel-logout";
import { createClientCacheInvalidationRuntime } from "@backend/identity/client-snapshot";
import { createSourceUnitOfWork } from "@backend/platform/db";
import { testSsoPeppers } from "@backend/platform/db/testing/seed";
import { createOidcSigningKeys } from "@backend/platform/runtime/oidc-signing";
import { OidcTokenEndpointAuthMethod } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { createExclusiveRedisTestHarness, waitForCondition } from "@iam/test-support/external-test-resources";
import * as rp from "openid-client";
import { ssoSigningKeyJson } from "../support/sso-testkit";
import { createBrowserRequest, createOidcRpFixture, verifyLogoutToken } from "./oidc-rp.fixture";

const redisHarness = createExclusiveRedisTestHarness();

const redirectUri = "https://rp.example/callback";
let candidate: Awaited<ReturnType<typeof createOidcRpFixture>>;

beforeAll(async () => {
  candidate = await createOidcRpFixture(redisHarness, redirectUri);
}, 45_000);

afterAll(() => redisHarness.reset());

const scenarios = [
  ["internal public with logout hint and state", "internal", "public", "normal"],
  ["internal confidential without logout parameters", "internal", "confidential", "none"],
  ["external public with logout state", "external", "public", "state-only"],
  ["external confidential with a logout hint", "external", "confidential", "hint-only"],
  ["external public with client_id and logout state", "external", "public", "client-id"],
  ["external Confidential Post without PKCE", "external", "confidential-post", "normal"],
  ["default client_secret_post with OIDC discovery", "internal", "default-post", "normal"],
  ["default client_secret_post with RFC 8414 discovery", "external", "default-post-oauth2", "normal"],
] as const;

function discover(issuer: URL, clientId: string, secret: string, clientType: (typeof scenarios)[number][2]) {
  const execute = [rp.allowInsecureRequests, rp.enableNonRepudiationChecks];
  switch (clientType) {
    case "default-post":
      return rp.discovery(issuer, clientId, secret, undefined, { execute });
    case "default-post-oauth2":
      return rp.discovery(issuer, clientId, secret, undefined, { execute, algorithm: "oauth2" });
    case "public":
      return rp.discovery(issuer, clientId, { token_endpoint_auth_method: "none" }, rp.None(), { execute });
    case "confidential-post":
      return rp.discovery(
        issuer,
        clientId,
        { token_endpoint_auth_method: "client_secret_post" },
        rp.ClientSecretPost(secret),
        { execute },
      );
    case "confidential":
      return rp.discovery(
        issuer,
        clientId,
        { token_endpoint_auth_method: "client_secret_basic" },
        rp.ClientSecretBasic(secret),
        { execute },
      );
  }
}

test.each(scenarios)(
  "independent openid-client validates %s",
  async (_name, entry, clientType, logoutMode) => {
    const post = clientType === "confidential-post";
    const identity = await candidate.createIdentity(
      post
        ? {
            confidentialSettings: {
              tokenEndpointAuthMethod: OidcTokenEndpointAuthMethod.ClientSecretPost,
              pkceRequired: false,
            },
          }
        : {},
    );
    const slots = await candidate.db.query.clientSsoSecrets.findMany({
      columns: { slot: true, clientCode: true, pepperVersion: true },
      where: { clientCode: { in: [identity.publicClientId, identity.clientId] } },
    });
    expect(slots).toEqual([{ clientCode: identity.clientId, slot: "current", pepperVersion: "v1" }]);
    let sharedJwks: unknown;
    for (const origin of new Set(Object.values(candidate.origins))) {
      const discoveryUrl = `${origin}/oidc/.well-known/openid-configuration`;
      const discoveryResponse = await fetch(discoveryUrl);
      expect(discoveryResponse.status).toBe(200);
      const metadata = await discoveryResponse.json();
      expect(metadata).toMatchObject({
        issuer: `${origin}/oidc`,
        authorization_response_iss_parameter_supported: true,
        backchannel_logout_supported: true,
        backchannel_logout_session_supported: true,
        grant_types_supported: ["authorization_code", "refresh_token"],
        scopes_supported: [
          "openid",
          "profile",
          "phone",
          "iam:custom_attributes",
          "iam:employments",
          "iam:authorization",
        ],
        claims_supported: [
          "sub",
          "sid",
          "iss",
          "aud",
          "exp",
          "iat",
          "auth_time",
          "nonce",
          "amr",
          "preferred_username",
          "name",
          "phone_number",
          "iam:custom_attributes",
          "iam:employments",
          "iam:authorization",
        ],
      });
      for (const endpoint of [
        "authorization_endpoint",
        "token_endpoint",
        "revocation_endpoint",
        "introspection_endpoint",
        "userinfo_endpoint",
        "jwks_uri",
        "end_session_endpoint",
      ])
        expect(new URL(metadata[endpoint]).origin).toBe(origin);
      const jwksResponse = await fetch(metadata.jwks_uri);
      expect(jwksResponse.status).toBe(200);
      for (const response of [discoveryResponse, jwksResponse]) {
        expect(response.headers.get("Cache-Control")).toBe("public, max-age=300");
        expect(response.headers.has("Pragma")).toBe(false);
      }
      for (const url of [discoveryUrl, metadata.jwks_uri]) {
        const preflight = await fetch(url, {
          method: "OPTIONS",
          headers: { Origin: "https://rp.example", "Access-Control-Request-Method": "GET" },
        });
        expect(preflight.status).toBe(204);
        expect(preflight.headers.get("Cache-Control")).toBe("public, max-age=300");
        expect(preflight.headers.has("Pragma")).toBe(false);
        expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe("*");
        expect(preflight.headers.get("Vary") ?? "").not.toMatch(/origin/iu);
      }
      const jwks = await jwksResponse.json();
      expect(jwks.keys.length).toBeGreaterThan(0);
      if (sharedJwks) expect(jwks).toEqual(sharedJwks);
      sharedJwks = jwks;
    }
    const origin = candidate.origins[entry];
    const clientId = clientType === "public" ? identity.publicClientId : identity.clientId;
    // Each scenario owns a fresh browser, user and Client; previous authentication
    // must not satisfy the initial authorization request or influence the ID Token.
    const { cookies, request: browserRequest } = createBrowserRequest();
    const config = await discover(new URL(`${origin}/oidc`), clientId, identity.secret, clientType);
    const verifier = rp.randomPKCECodeVerifier();
    const nonce = rp.randomNonce();
    const state = clientType === "public" ? undefined : rp.randomState();
    const authorize = rp.buildAuthorizationUrl(config, {
      redirect_uri: redirectUri,
      scope: "openid profile phone iam:custom_attributes email offline_access",
      ...(state === undefined ? {} : { state }),
      nonce,
      ...(post ? {} : { code_challenge: await rp.calculatePKCECodeChallenge(verifier), code_challenge_method: "S256" }),
    });
    const loginRedirect = await browserRequest(authorize);
    expect(loginRedirect.status).toBe(302);
    expect(loginRedirect.headers.get("location")).toStartWith("/login?");
    const loginUrl = new URL(loginRedirect.headers.get("location")!, origin);
    expect(loginUrl.pathname).toBe("/login");
    const login = await browserRequest(`${origin}/__fixture/login${loginUrl.search}`, {
      method: "POST",
      headers: { "X-Fixture-Login-Key": identity.fixtureLoginKey },
    });
    const loginBody = await login.text();
    expect({ status: login.status, body: loginBody }).toMatchObject({ status: 200 });
    expect(cookies.get("global_session")).toMatch(/^us_[\w-]{43}$/u);
    const resume = await browserRequest(
      `${origin}/oidc/resume?${new URLSearchParams({ oidcReturn: loginUrl.searchParams.get("oidcReturn")! })}`,
    );
    expect(resume.status).toBe(303);
    const callback = new URL(resume.headers.get("location")!);
    expect(callback.searchParams.get("iss")).toBe(`${origin}/oidc`);
    expect(callback.searchParams.get("state")).toBe(state ?? null);
    const tokens = await rp.authorizationCodeGrant(config, callback, {
      ...(post ? {} : { pkceCodeVerifier: verifier }),
      expectedNonce: nonce,
      ...(state === undefined ? {} : { expectedState: state }),
      idTokenExpected: true,
    });
    expect(tokens.scope).toBe("openid profile phone iam:custom_attributes");
    const claims = tokens.claims();
    expect(claims).toMatchObject({
      sub: identity.subjectIdentifier,
      sid: expect.stringMatching(/^sid_[A-Za-z0-9_-]{43}$/u),
      iss: `${origin}/oidc`,
      aud: clientId,
      nonce,
      amr: ["pwd"],
      name: "Conformance User",
      preferred_username: identity.username,
    });
    expect(claims?.auth_time).toBeNumber();
    expect(claims).not.toHaveProperty("iam:custom_attributes");
    expect(claims).not.toHaveProperty("iam:employments");
    expect(claims).not.toHaveProperty("iam:authorization");
    const peer = candidate.origins[entry === "internal" ? "external" : "internal"];
    const wrongIssuer = await fetch(`${peer}/oidc/me`, {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    expect(wrongIssuer.status).toBe(401);
    expect(await wrongIssuer.json()).toMatchObject({ error: "invalid_token" });
    const userInfo = await rp.fetchUserInfo(config, tokens.access_token, identity.subjectIdentifier);
    expect(userInfo).toMatchObject({
      sub: identity.subjectIdentifier,
      name: "Conformance User",
      preferred_username: identity.username,
      phone_number: identity.mobile,
      "iam:custom_attributes": { remote: false },
    });
    const logoutState = rp.randomState();
    const logoutParameters: Record<string, string> = {};
    const redirectsToRp = logoutMode === "normal" || logoutMode === "client-id";
    if (logoutMode === "normal" || logoutMode === "hint-only") logoutParameters.id_token_hint = tokens.id_token!;
    if (logoutMode === "client-id") logoutParameters.client_id = clientId;
    if (redirectsToRp) logoutParameters.post_logout_redirect_uri = redirectUri;
    if (redirectsToRp || logoutMode === "state-only") logoutParameters.state = logoutState;
    const logoutUrl = rp.buildEndSessionUrl(config, logoutParameters);
    let logout = await browserRequest(logoutUrl);
    if (!logoutParameters.id_token_hint) {
      expect(logout.status).toBe(200);
      const html = await logout.text();
      const xsrf = /name="xsrf" value="([^"]+)"/u.exec(html)?.[1];
      if (!xsrf) throw new Error("Expected a logout confirmation token");
      expect(xsrf).toMatch(/^[\w-]{43}$/u);
      logout = await browserRequest(`${origin}/oidc/session/end/confirm`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ xsrf, logout: "yes" }),
      });
    }
    expect(logout.status).toBe(303);
    if (!redirectsToRp) expect(logout.headers.get("location")).toBe("/oidc/session/end/success");
    const postLogout = new URL(logout.headers.get("location")!, origin);
    expect(`${postLogout.origin}${postLogout.pathname}`).toBe(
      redirectsToRp ? redirectUri : `${origin}/oidc/session/end/success`,
    );
    expect(postLogout.searchParams.get("state")).toBe(redirectsToRp ? logoutState : null);
    if (redirectsToRp) {
      const repeat = await browserRequest(logoutUrl);
      expect(repeat.status).toBe(303);
      expect(repeat.headers.get("location")).toBe(postLogout.href);
      expect(repeat.headers.getSetCookie()).toEqual([]);
      expect(await repeat.text()).toBe("");
    }
    let rejected: unknown;
    try {
      await rp.fetchUserInfo(config, tokens.access_token, identity.subjectIdentifier);
    } catch (error) {
      rejected = error;
    }
    expect(rejected).toBeInstanceOf(rp.WWWAuthenticateChallengeError);
  },
  45000,
);

test("an independent RP observes fresh ID Tokens without losing sibling tokens until the browser changes accounts", async () => {
  const firstAccount = await candidate.createIdentity();
  const secondAccount = await candidate.createIdentity();
  const origin = candidate.origins.external;
  const { cookies, request } = createBrowserRequest();
  const login = async (fixtureLoginKey: string, search = "") => {
    const response = await request(`${origin}/__fixture/login${search}`, {
      method: "POST",
      headers: { "X-Fixture-Login-Key": fixtureLoginKey },
    });
    expect(response.status).toBe(200);
  };
  async function authorize(clientId: string, fixtureLoginKey: string, prompt: "none" | "login") {
    const config = await rp.discovery(new URL(`${origin}/oidc`), clientId, undefined, rp.None(), {
      execute: [rp.allowInsecureRequests, rp.enableNonRepudiationChecks],
    });
    const verifier = rp.randomPKCECodeVerifier();
    const nonce = rp.randomNonce();
    const response = await request(
      rp.buildAuthorizationUrl(config, {
        redirect_uri: redirectUri,
        scope: "openid profile",
        nonce,
        prompt,
        code_challenge: await rp.calculatePKCECodeChallenge(verifier),
        code_challenge_method: "S256",
      }),
    );
    const location = response.headers.get("Location");
    if (!location) throw new Error("Expected an authorization redirect");
    let callback = new URL(location, origin);
    if (prompt === "login") {
      expect(response.status).toBe(302);
      expect(callback.pathname).toBe("/login");
      const guard = await request(`${origin}/oidc/login-guard${callback.search}`);
      expect(await guard.json()).toMatchObject({ decision: "login", reauth: true });
      await login(fixtureLoginKey, callback.search);
      const resume = await request(`${origin}/oidc/resume${callback.search}`);
      const resumedLocation = resume.headers.get("Location");
      if (!resumedLocation) throw new Error("Expected a callback after reauthentication");
      callback = new URL(resumedLocation);
    }
    expect(callback.searchParams.get("code")).toBeTruthy();
    return await rp.authorizationCodeGrant(config, callback, {
      pkceCodeVerifier: verifier,
      expectedNonce: nonce,
      idTokenExpected: true,
    });
  }
  const readUserInfo = (token: string) => fetch(`${origin}/oidc/me`, { headers: { Authorization: `Bearer ${token}` } });

  await login(firstAccount.fixtureLoginKey);
  const root = cookies.get("global_session");
  const sibling = await authorize(firstAccount.publicClientId, firstAccount.fixtureLoginKey, "none");
  await Bun.sleep(1100);
  const fresh = await authorize(secondAccount.publicClientId, firstAccount.fixtureLoginKey, "login");
  expect(cookies.get("global_session")).toBe(root);
  expect(fresh.claims()).toMatchObject({ sub: firstAccount.subjectIdentifier, amr: ["pwd"] });
  expect(Number(fresh.claims()?.auth_time)).toBeGreaterThan(Number(sibling.claims()?.auth_time));
  expect((await readUserInfo(sibling.access_token)).status).toBe(200);

  const switched = await authorize(secondAccount.publicClientId, secondAccount.fixtureLoginKey, "login");
  expect(cookies.get("global_session")).not.toBe(root);
  expect(switched.claims()).toMatchObject({ sub: secondAccount.subjectIdentifier, amr: ["pwd"] });
  expect((await readUserInfo(sibling.access_token)).status).toBe(401);
  expect((await readUserInfo(fresh.access_token)).status).toBe(401);
  expect((await readUserInfo(switched.access_token)).status).toBe(200);
}, 45000);

test.each(["internal", "external"] as const)(
  "independent openid-client validates interactive and silent admission errors at the %s issuer",
  async (entry) => {
    const identity = await candidate.createIdentity({
      publicClientAdmissionFilter: { field: "username", op: "eq", value: "another-user" },
    });
    const origin = candidate.origins[entry];
    const config = await rp.discovery(
      new URL(`${origin}/oidc`),
      identity.publicClientId,
      { token_endpoint_auth_method: "none" },
      rp.None(),
      { execute: [rp.allowInsecureRequests] },
    );
    const { request } = createBrowserRequest();
    const login = await request(`${origin}/__fixture/login`, {
      method: "POST",
      headers: { "X-Fixture-Login-Key": identity.fixtureLoginKey },
    });
    expect(login.status).toBe(200);
    for (const silent of [false, true]) {
      const verifier = rp.randomPKCECodeVerifier();
      const state = rp.randomState();
      const authorize = rp.buildAuthorizationUrl(config, {
        redirect_uri: redirectUri,
        scope: "openid",
        state,
        code_challenge: await rp.calculatePKCECodeChallenge(verifier),
        code_challenge_method: "S256",
        ...(silent ? { prompt: "none" } : {}),
      });
      const response = await request(authorize);
      expect(response.status).toBe(303);
      const location = response.headers.get("location");
      if (!location) throw new Error("Expected OIDC callback redirect");
      const callback = new URL(location);
      expect(`${callback.origin}${callback.pathname}`).toBe(redirectUri);
      let rejected: unknown;
      try {
        await rp.authorizationCodeGrant(config, callback, { pkceCodeVerifier: verifier, expectedState: state });
      } catch (error) {
        rejected = error;
      }
      if (!(rejected instanceof rp.AuthorizationResponseError))
        throw new Error("Expected OIDC authorization error", { cause: rejected });
      expect(rejected.error).toBe("access_denied");
      expect(rejected.cause.get("state")).toBe(state);
      expect(rejected.cause.get("iss")).toBe(`${origin}/oidc`);
      expect(rejected.cause.get("error_uri")).toBe(
        silent ? null : `${origin}/portal/application-access-denied?client=${identity.publicClientId}`,
      );
    }
  },
  45_000,
);

async function authorizeConfidential(
  method: "confidential" | "default-post",
  responseMode: "query" | "form_post" = "query",
  backchannelLogoutUri?: string,
) {
  const identity = await candidate.createIdentity({
    refreshToken: { enabled: true },
    backchannelLogoutUri,
    backchannelLogoutSessionRequired: backchannelLogoutUri ? true : undefined,
  });
  const origin = candidate.origins.internal;
  const issuer = new URL(`${origin}/oidc`);
  const config = await discover(issuer, identity.clientId, identity.secret, method);
  const { request } = createBrowserRequest();
  const login = await request(`${origin}/__fixture/login`, {
    method: "POST",
    headers: { "X-Fixture-Login-Key": identity.fixtureLoginKey },
  });
  expect(login.status).toBe(200);
  const verifier = rp.randomPKCECodeVerifier();
  const expectedState = rp.randomState();
  const expectedNonce = rp.randomNonce();
  const authorization = rp.buildAuthorizationUrl(config, {
    redirect_uri: redirectUri,
    scope: "openid profile",
    state: expectedState,
    nonce: expectedNonce,
    response_mode: responseMode,
    code_challenge: await rp.calculatePKCECodeChallenge(verifier),
    code_challenge_method: "S256",
  });
  const redirect = await request(authorization);
  const checks = { pkceCodeVerifier: verifier, expectedState, expectedNonce, idTokenExpected: true };
  return { config, identity, issuer, checks, redirect, request };
}

async function startCodeGrant(method: "confidential" | "default-post" = "default-post", backchannelLogoutUri?: string) {
  const { config, identity, issuer, checks, redirect, request } = await authorizeConfidential(
    method,
    "query",
    backchannelLogoutUri,
  );
  expect(redirect.status).toBe(303);
  const location = redirect.headers.get("Location");
  if (!location) throw new Error("Expected OIDC callback redirect");
  const callback = new URL(location);
  expect(callback.searchParams.get("code")).toMatch(/^ac_[A-Za-z0-9_-]{43}$/u);
  expect(callback.searchParams.get("iss")).toBe(issuer.href);
  expect(callback.searchParams.get("state")).toBe(checks.expectedState);
  return { config, identity, issuer, callback, checks, request };
}

test.each(["confidential", "default-post"] as const)(
  "independent openid-client introspects and revokes tokens with %s",
  async (method) => {
    const { config, identity, issuer, callback, checks } = await startCodeGrant(method);
    const tokens = await rp.authorizationCodeGrant(config, callback, checks);
    if (!tokens.refresh_token) throw new Error("Expected refresh token");
    const claims = {
      active: true,
      client_id: identity.clientId,
      aud: identity.clientId,
      iss: issuer.href,
      sub: identity.subjectIdentifier,
      scope: "openid profile",
    };
    expect(await rp.tokenIntrospection(config, tokens.access_token)).toMatchObject({ ...claims, token_type: "Bearer" });
    await rp.tokenRevocation(config, tokens.access_token, { token_type_hint: "access_token" });
    expect((await rp.tokenIntrospection(config, tokens.access_token)).active).toBe(false);
    expect(await rp.tokenIntrospection(config, tokens.refresh_token)).toMatchObject({
      ...claims,
      token_type: "refresh_token",
    });
    await rp.tokenRevocation(config, tokens.refresh_token);
    expect((await rp.tokenIntrospection(config, tokens.refresh_token)).active).toBe(false);
  },
  45_000,
);

test("refresh narrows to profile, retries for five seconds and revokes the family on late replay", async () => {
  const { config, callback, checks } = await startCodeGrant();
  const initial = await rp.authorizationCodeGrant(config, callback, checks);
  if (!initial.refresh_token) throw new Error("Expected refresh token");
  const refresh = (token: string) => rp.refreshTokenGrant(config, token, { scope: "profile" });
  const rotated = await refresh(initial.refresh_token);
  const started = performance.now();
  if (!rotated.refresh_token) throw new Error("Expected rotated refresh token");
  expect(rotated.refresh_token).not.toBe(initial.refresh_token);
  expect(rotated.access_token).not.toBe(initial.access_token);
  expect(rotated.scope).toBe("profile");
  expect(rotated).not.toHaveProperty("id_token");
  expect(await rp.tokenIntrospection(config, rotated.access_token)).toMatchObject({ active: true, scope: "profile" });
  await Bun.sleep(4000);
  expect(await refresh(initial.refresh_token)).toEqual(rotated);
  const active = [initial.access_token, rotated.access_token, rotated.refresh_token];
  for (const token of active) expect((await rp.tokenIntrospection(config, token)).active).toBe(true);
  await Bun.sleep(Math.max(0, 5100 - (performance.now() - started)));
  for (const token of [initial.refresh_token, rotated.refresh_token]) {
    const error = await captureRejection(refresh(token));
    expect(error).toBeInstanceOf(rp.ResponseBodyError);
    expect(error).toMatchObject({ status: 400, error: "invalid_grant" });
  }
  for (const token of active) expect((await rp.tokenIntrospection(config, token)).active).toBe(false);
}, 15000);

test("openid-client surfaces a retryable Redis client authentication limit", async () => {
  const { clientId } = await candidate.createIdentity();
  const issuer = new URL(`${candidate.origins.internal}/oidc`);
  const config = await discover(issuer, clientId, "incorrect", "default-post");
  const attempt = () => captureRejection(rp.refreshTokenGrant(config, "unused"));
  for (let i = 0; i < 5; i++) expect(await attempt()).toMatchObject({ status: 400, error: "invalid_client" });
  const error = await attempt();
  if (!(error instanceof rp.ResponseBodyError)) throw new Error("Expected an OAuth response error", { cause: error });
  expect(error.status).toBe(429);
  expect(error.error).toBe("temporarily_unavailable");
  expect(error.response.headers.get("Retry-After")).toMatch(/^[1-9]\d*$/u);
  for (const value of [error.error, error.error_description ?? ""])
    expect(value).not.toMatch(/invalid_client|invalid_grant/iu);
});

test.each(["iss", "missing iss", "state", "nonce", "code_verifier"] as const)(
  "openid-client rejects an authorization code flow with invalid input (%s)",
  async (field) => {
    const { config, callback, checks } = await startCodeGrant();
    switch (field) {
      case "iss":
        callback.searchParams.set("iss", "https://wrong.example/oidc");
        break;
      case "missing iss":
        callback.searchParams.delete("iss");
        break;
      case "state":
        callback.searchParams.set("state", rp.randomState());
        break;
      case "nonce":
        checks.expectedNonce = rp.randomNonce();
        break;
      case "code_verifier":
        checks.pkceCodeVerifier = rp.randomPKCECodeVerifier();
        break;
    }
    const error = await captureRejection(rp.authorizationCodeGrant(config, callback, checks));
    if (field === "code_verifier") {
      expect(error).toBeInstanceOf(rp.ResponseBodyError);
      expect(error).toMatchObject({ status: 400, error: "invalid_grant" });
    } else {
      expect(error).toBeInstanceOf(rp.ClientError);
      expect(error).toMatchObject({
        code: field === "nonce" ? "OAUTH_JWT_CLAIM_COMPARISON_FAILED" : "OAUTH_INVALID_RESPONSE",
      });
    }
  },
);

test("form_post restricts inline content to SHA-256 hashes and supplies a redeemable callback", async () => {
  const { config, issuer, checks, redirect } = await authorizeConfidential("default-post", "form_post");
  expect(redirect.status).toBe(200);
  const html = await redirect.text();
  const csp = redirect.headers.get("Content-Security-Policy");
  expect(csp).not.toContain("unsafe-inline");
  for (const tag of ["script", "style"]) {
    const content = new RegExp(`<${tag}>(.*?)</${tag}>`, "su").exec(html)?.[1];
    if (!content) throw new Error(`Missing form_post ${tag}`);
    const hash = createHash("sha256").update(content).digest("base64");
    expect(csp).toContain(`${tag}-src 'sha256-${hash}'`);
  }
  expect(html).toContain(`<form method="post" action="${redirectUri}">`);
  const body = new URLSearchParams();
  for (const [, name, value] of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/gu))
    if (name && value !== undefined) body.append(name, value);
  expect(body.get("code")).toMatch(/^ac_[A-Za-z0-9_-]{43}$/u);
  expect(body.get("state")).toBe(checks.expectedState);
  expect(body.get("iss")).toBe(issuer.href);
  const callback = new Request(redirectUri, { method: "POST", body });
  const tokens = await rp.authorizationCodeGrant(config, callback, checks);
  expect(tokens.access_token).toBeTruthy();
});

test("UserInfo challenges missing credentials without an error and both discovery endpoints allow any origin", async () => {
  const origin = candidate.origins.external;
  const headers = { Origin: "https://rp.example" };
  const me = await fetch(`${origin}/oidc/me`, { headers });
  expect(me.status).toBe(401);
  expect(await me.text()).toBe("");
  expect(me.headers.get("WWW-Authenticate")).toBe(`Bearer realm="${origin}/oidc"`);
  const exposed = me.headers.get("Access-Control-Expose-Headers")?.toLowerCase().split(/,\s*/u);
  expect(exposed).toContain("retry-after");
  expect(exposed).toContain("www-authenticate");
  for (const path of ["/.well-known/oauth-authorization-server/oidc", "/oidc/.well-known/openid-configuration"]) {
    const response = await fetch(origin + path, { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response.headers.get("Vary") ?? "").not.toMatch(/origin/iu);
  }
});

test("openid-client refreshes with either slot until the corresponding secret is revoked", async () => {
  const { config: original, identity, issuer, callback, checks } = await startCodeGrant("confidential");
  const tokens = await rp.authorizationCodeGrant(original, callback, checks);
  const { db, redis } = candidate;
  const { sso } = createClientAdmin({
    clientRepository: createClientRepository(db),
    clientSsoSecretPeppers: testSsoPeppers,
    uow: createSourceUnitOfWork(db, console),
    clientCache: createClientCacheInvalidationRuntime({ redis }),
  });
  const target = { clientCode: identity.clientId };
  const rotated = await sso.rotateSecret({ ...target, overlapHours: 24 });
  const current = await discover(issuer, identity.clientId, rotated.secret, "confidential");
  const previous = async () => (await sso.detail(identity.clientId)).ssoSecretState.previous;
  expect(await previous()).toMatchObject({
    expiresAt: new Date(Date.parse(rotated.createdAt) + 86_400_000).toISOString(),
    lastUsedAt: null,
  });

  async function refresh(config: rp.Configuration, token?: string) {
    if (!token) throw new Error("Expected refresh token");
    const result = await rp.refreshTokenGrant(config, token);
    expect(result.access_token).toBeTruthy();
    return result.refresh_token;
  }
  async function rejected(config: rp.Configuration, token?: string) {
    const error = await captureRejection(refresh(config, token));
    if (!(error instanceof rp.WWWAuthenticateChallengeError)) throw error;
    expect(error.status).toBe(401);
    expect(await error.response.json()).toMatchObject({ error: "invalid_client" });
  }
  const first = await refresh(current, tokens.refresh_token);
  expect((await previous())?.lastUsedAt).toBeNull();
  const second = await refresh(original, first);
  await waitForCondition(async () => !!(await previous())?.lastUsedAt, {
    timeoutMs: 2000,
    description: "previous secret usage",
  });
  await sso.revokePreviousSecret(target);
  await rejected(original, second);
  const third = await refresh(current, second);
  await sso.revokeAllSecrets(target);
  await rejected(current, third);
  await rejected(original, third);
});

test("openid-client discovers back-channel logout and the RP verifies a session-bound Logout Token", async () => {
  const received: string[] = [];
  const listener = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== "/logout")
        return new Response(null, { status: 404 });
      const token = (await request.formData()).get("logout_token");
      if (typeof token !== "string") return new Response(null, { status: 400 });
      received.push(token);
      return new Response(null, { status: 200 });
    },
  });
  try {
    const { config, identity, issuer, callback, checks, request } = await startCodeGrant(
      "confidential",
      new URL("/logout", listener.url).href,
    );
    expect(config.serverMetadata()).toMatchObject({
      backchannel_logout_supported: true,
      backchannel_logout_session_supported: true,
      jwks_uri: `${issuer}/jwks`,
    });
    const tokens = await rp.authorizationCodeGrant(config, callback, checks);
    const sid = tokens.claims()?.sid;
    if (!tokens.id_token || typeof sid !== "string" || !sid) throw new Error("Missing ID Token or sid");
    const logout = (hint: string) => request(rp.buildEndSessionUrl(config, { id_token_hint: hint }));
    expect((await logout(tokens.id_token)).status).toBe(303);
    const dispatcher = createBackchannelLogoutDispatcher({
      db: candidate.db,
      sql: candidate.db.$client,
      signer: createOidcSigningKeys(ssoSigningKeyJson()),
      allowLoopback: true,
    });
    expect(await dispatcher.processBatchOnce()).toBe(1);
    expect(received).toHaveLength(1);
    const [token] = received;
    if (!token) throw new Error("Missing logout_token");
    await verifyLogoutToken(token, {
      issuer: issuer.href,
      clientId: identity.clientId,
      subject: identity.subjectIdentifier,
      sid,
    });
    const rejected = await logout(token);
    expect(rejected.status).toBe(400);
    expect(await rejected.text()).toContain("Invalid id_token_hint");
  } finally {
    await listener.stop(true);
  }
});
