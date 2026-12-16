import { Buffer } from "node:buffer";
import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { auditLogs, clientSsoSecrets, clients } from "@iam/backend/platform/db/schema/public";
import { type ClientSsoConfig, ClientSsoProtocol, OidcClientType, OidcScope, SubjectClaim } from "@iam/contracts-core";
import { type APIResponse, expect, type Page } from "@playwright/test";
import { createPkceS256Pair, receiveOidcAuthorizationCallback } from "../../src/journeys/oidc-rp.ts";
import { createE2eDatabase } from "../../src/runtime/database.ts";
import type { E2ERunContext } from "../../src/runtime/e2e-context.ts";
import { test as base } from "../../src/runtime/e2e-test.ts";
import { createE2ESsoSlot } from "../../src/seed/seed-fixtures.ts";

type Database = ReturnType<typeof createE2eDatabase>["db"];

const test = base.extend<{ db: Database }>({
  db: async ({ runtime }, use) => {
    const { db, close } = createE2eDatabase(runtime.databaseUrl);
    try {
      await use(db);
    } finally {
      await close();
    }
  },
});

// Playwright traces collect wire requests and responses containing live credentials.
test.use({ trace: "off" });

const refreshToken = { enabled: true, accessTokenTtlSeconds: 600, ttlSeconds: 3600 };

test("OIDC rotates online refresh tokens, narrows disclosure and ends refresh at IAM logout", async ({
  browser,
  db,
  page,
  request,
  runtime,
}) => {
  const { origin, references } = runtime;
  const issuer = `${origin}/oidc`;
  const redirectUri = references.oidcRedirectUri;
  const clientId = await createClient(db, {
    protocol: ClientSsoProtocol.Oidc,
    clientType: OidcClientType.Public,
    allowedScopes: [OidcScope.OpenId, OidcScope.Profile],
    redirectUris: [redirectUri],
    postLogoutRedirectUris: [],
    refreshToken,
  });
  const tokenEndpoint = `${issuer}/token`;
  const refresh = (token: string, scope?: string) =>
    request.post(tokenEndpoint, {
      form: {
        client_id: clientId,
        grant_type: "refresh_token",
        refresh_token: token,
        ...(scope === undefined ? {} : { scope }),
      },
    });
  const userInfo = (token: string) => request.get(`${issuer}/me`, { headers: { Authorization: `Bearer ${token}` } });

  async function loginAndExchange(loginPage: Page) {
    const pkce = createPkceS256Pair();
    const state = randomUUID();
    const nonce = randomUUID();
    const authorization = new URL(`${issuer}/auth`);
    authorization.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: "openid profile",
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
      state,
      nonce,
    }).toString();
    await login(loginPage, authorization, runtime);
    const callback = new URL(redirectUri);
    await expect(loginPage).toHaveURL((url) => url.origin === callback.origin && url.pathname === callback.pathname);
    const { code } = receiveOidcAuthorizationCallback(loginPage.url(), { redirectUri, state });
    const response = await request.post(tokenEndpoint, {
      form: {
        client_id: clientId,
        code,
        code_verifier: pkce.verifier,
        grant_type: "authorization_code",
        redirect_uri: redirectUri,
      },
    });
    return { tokens: await readOidcTokens(response, "openid profile"), nonce };
  }

  const { tokens: first, nonce } = await loginAndExchange(page);
  const jwks = await request.get(`${issuer}/jwks`);
  expect(jwks.status()).toBe(200);
  const { keys } = (await jwks.json()) as { keys: (JsonWebKey & { kid: string })[] };
  const originalClaims = verifyIdToken(first.id_token, keys, issuer, clientId);
  expect(originalClaims).toMatchObject({
    auth_time: expect.any(Number),
    nonce,
    preferred_username: references.adminUsername,
    sub: references.adminSubjectIdentifier,
  });

  const rejectedAsAccessToken = await userInfo(first.refresh_token);
  expect(rejectedAsAccessToken.status()).toBe(401);
  expect(await rejectedAsAccessToken.json()).toMatchObject({ error: "invalid_token" });

  const second = await readOidcTokens(await refresh(first.refresh_token, "openid"), "openid");
  const claims = verifyIdToken(second.id_token, keys, issuer, clientId);
  expect(claims).toMatchObject({ sub: originalClaims.sub, auth_time: originalClaims.auth_time });
  expect(claims).not.toHaveProperty("nonce");
  const narrowedUserInfo = await userInfo(second.access_token);
  expect(narrowedUserInfo.status()).toBe(200);
  expect(await narrowedUserInfo.json()).toEqual({ sub: originalClaims.sub });
  const expanded = await refresh(second.refresh_token, "openid profile phone");
  expect(expanded.status()).toBe(400);
  expect(await expanded.json()).toMatchObject({ error: "invalid_scope" });

  const third = await readOidcTokens(await refresh(second.refresh_token), "openid profile");
  expect(new Set([first.refresh_token, second.refresh_token, third.refresh_token]).size).toBe(3);
  expect((await userInfo(third.access_token)).status()).toBe(200);
  // Rotating the successor ends the first token's retry window immediately.
  const replay = await refresh(first.refresh_token, "openid");
  expect(replay.status()).toBe(400);
  expect(await replay.json()).toMatchObject({ error: "invalid_grant" });
  const revokedRefresh = await refresh(third.refresh_token);
  expect(revokedRefresh.status()).toBe(400);
  expect(await revokedRefresh.json()).toMatchObject({ error: "invalid_grant" });
  const revokedAccess = await userInfo(third.access_token);
  expect(revokedAccess.status()).toBe(401);
  expect(await revokedAccess.json()).toMatchObject({ error: "invalid_token" });

  const newSession = await browser.newContext();
  try {
    const newPage = await newSession.newPage();
    const { tokens } = await loginAndExchange(newPage);
    expect((await userInfo(tokens.access_token)).status()).toBe(200);
    await newPage.goto(`${issuer}/session/end`);
    await newPage.locator('form[id="op.logoutForm"] button[name="logout"][value="yes"]').click();
    await expect(newPage).toHaveURL(`${issuer}/session/end/success`);
    const signedOut = await refresh(tokens.refresh_token);
    expect(signedOut.status()).toBe(400);
    expect(await signedOut.json()).toMatchObject({ error: "invalid_grant" });
    await expectCleanAudit(db, [first.refresh_token, second.refresh_token, third.refresh_token, tokens.refresh_token]);
  } finally {
    await newSession.close();
  }
});

test("Custom SSO rotates online refresh tokens and rejects them at session endpoints", async ({
  db,
  page,
  request,
  runtime,
}) => {
  const { origin, references } = runtime;
  const callback = new URL("/e2e/business/callback", origin);
  const redirectUri = `${origin}/e2e/business/landing`;
  const secret = randomUUID();
  const clientId = await createClient(
    db,
    {
      protocol: ClientSsoProtocol.CustomSso,
      callbackEndpoints: [callback.href],
      validRedirectUrls: [redirectUri],
      subjectClaims: [SubjectClaim.SubjectIdentifier, SubjectClaim.ProfileUsername],
      refreshToken,
    },
    { secret, pepperHex: runtime.ssoPepperHex },
  );
  const headers = {
    Authorization: `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${secret}`).toString("base64")}`,
  };
  const configuration = await request.get(`${origin}/sso/.well-known/authentication-configuration`);
  expect(configuration.status()).toBe(200);
  const { data } = (await configuration.json()) as { data: { tokenRefreshEndpoint: string } };
  expect(data.tokenRefreshEndpoint).toBe(`${origin}/sso/token/refresh`);

  const state = randomUUID();
  const authorization = new URL("/sso/authorize", origin);
  authorization.search = new URLSearchParams({ client: clientId, redirectUrl: redirectUri, state }).toString();
  await login(page, authorization, runtime);
  await expect(page).toHaveURL((url) => url.origin === callback.origin && url.pathname === callback.pathname);
  const params = new URL(page.url()).searchParams;
  expect(params.get("state")).toBe(state);
  expect(params.get("redirectUrl")).toBe(redirectUri);
  const code = params.get("code");
  if (!code) throw new Error("Custom SSO callback did not receive a Code");
  const first = await readCustomSsoTokens(
    await request.post(`${origin}/sso/token`, { headers, form: { code, redirect_uri: redirectUri } }),
  );
  const refresh = (token: string) =>
    request.post(data.tokenRefreshEndpoint, { headers, form: { refresh_token: token } });
  const delivery = (endpoint: "user-info" | "authz", token: string) =>
    request.get(`${origin}/api/iam/sso/${endpoint}`, {
      headers: {
        Authorization: token,
        Client: encodeURIComponent(clientId),
        "X-Forwarded-Uri": new URL(redirectUri).pathname,
      },
    });

  const second = await readCustomSsoTokens(await refresh(first.refreshToken));
  expect(second.sid !== first.sid).toBe(true);
  const userInfo = await delivery("user-info", second.sid);
  expect(userInfo.status()).toBe(200);
  expect(await userInfo.json()).toMatchObject({
    data: { subjectIdentifier: references.adminSubjectIdentifier, profile: { username: references.adminUsername } },
  });
  const authz = await delivery("authz", second.sid);
  expect(authz.status()).toBe(200);
  expect(authz.headers()["x-user-info"]).toEqual(expect.any(String));

  expect((await delivery("user-info", second.refreshToken)).status()).toBe(401);
  expect((await delivery("authz", second.refreshToken)).status()).toBe(401);
  // Use the separate API request context so the global_session cookie cannot authorize logout.
  const ignoredLogout = await request.get(`${origin}/sso/logout`, {
    params: { token: second.refreshToken },
    maxRedirects: 0,
  });
  expect(ignoredLogout.status()).toBe(302);
  expect(ignoredLogout.headers().location).toBe("/portal/login");
  expect((await delivery("user-info", second.sid)).status()).toBe(200);

  const third = await readCustomSsoTokens(await refresh(second.refreshToken));
  expect(new Set([first.refreshToken, second.refreshToken, third.refreshToken]).size).toBe(3);
  expect((await delivery("user-info", third.sid)).status()).toBe(200);
  const replay = await refresh(first.refreshToken);
  expect(replay.status()).toBe(401);
  expect(replay.headers()["x-iam-refresh-outcome"]).toBe("consumed");
  expect(replay.headers()["x-iam-token-compensation"]).toBe("revoked");
  expect((await refresh(third.refreshToken)).status()).toBe(401);
  expect((await delivery("user-info", third.sid)).status()).toBe(401);
  expect((await delivery("authz", third.sid)).status()).toBe(401);

  await expectCleanAudit(db, [first.refreshToken, second.refreshToken, third.refreshToken]);
});

async function createClient(
  db: Database,
  ssoConfig: ClientSsoConfig,
  credential?: { secret: string; pepperHex: string },
) {
  const clientCode = `e2e-refresh-${randomUUID()}`;
  await db.insert(clients).values({
    clientCode,
    clientName: "E2E online refresh",
    clientSecret: randomUUID(),
    extAttributes: {},
    ssoEnabled: true,
    ssoConfig,
  });
  if (credential)
    await db
      .insert(clientSsoSecrets)
      .values(createE2ESsoSlot(clientCode, credential.secret, credential.pepperHex, randomUUID(), new Date()));
  return clientCode;
}

async function login(page: Page, authorization: URL, runtime: E2ERunContext) {
  await page.goto(authorization.href);
  await expect(page).toHaveURL((url) => url.origin === authorization.origin && url.pathname === "/portal/login");
  await page.getByLabel("工号 / 账号").fill(runtime.references.adminUsername);
  await page.getByPlaceholder("请输入登录密码").fill(runtime.adminPassword);
  await page.getByRole("button", { name: "安全登录" }).click();
  await page.getByRole("button", { name: "跳过", exact: true }).click();
}

async function readOidcTokens(response: APIResponse, scope: string) {
  expect(response.status()).toBe(200);
  expect(response.headers()["cache-control"]).toBe("no-store");
  const tokens = await response.json();
  expect(tokens.token_type).toBe("Bearer");
  expect(tokens.scope).toBe(scope);
  expect(tokens.expires_in).toBeGreaterThan(0);
  expect(tokens.expires_in).toBeLessThanOrEqual(refreshToken.accessTokenTtlSeconds);
  return {
    access_token: readToken(tokens.access_token, "oa_"),
    id_token: readToken(tokens.id_token),
    refresh_token: readToken(tokens.refresh_token, "or_"),
  };
}

async function readCustomSsoTokens(response: APIResponse) {
  expect(response.status()).toBe(200);
  expect(response.headers()["cache-control"]).toBe("no-store");
  const body = await response.json();
  expect(body.code).toBe(200);
  expect(body.data?.ttl).toBeGreaterThan(0);
  expect(body.data.ttl).toBeLessThanOrEqual(refreshToken.accessTokenTtlSeconds);
  expect(body.data.refreshTtl).toBeGreaterThan(0);
  expect(body.data.refreshTtl).toBeLessThanOrEqual(refreshToken.ttlSeconds);
  return { sid: readToken(body.data.sid, "cs_"), refreshToken: readToken(body.data.refreshToken, "cr_") };
}

function readToken(value: unknown, prefix = "") {
  if (typeof value !== "string" || !value.startsWith(prefix) || value.length <= prefix.length) {
    throw new Error("Token response is missing an expected credential");
  }
  return value;
}

function verifyIdToken(token: string, keys: (JsonWebKey & { kid: string })[], issuer: string, clientId: string) {
  const parts = token.split(".");
  const [header, payload, signature] = parts;
  if (parts.length !== 3 || !header || !payload || !signature) throw new Error("Expected a signed ID Token");
  const { alg, kid } = JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
  expect(alg).toBe("RS256");
  const jwk = keys.find((key) => key.kid === kid);
  if (jwk === undefined) throw new Error("ID Token signing key was absent from JWKS");
  const key = createPublicKey({ key: jwk, format: "jwk" });
  expect(verify("RSA-SHA256", Buffer.from(`${header}.${payload}`), key, Buffer.from(signature, "base64url"))).toBe(
    true,
  );
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  expect(claims).toMatchObject({ iss: issuer, aud: clientId });
  expect(claims.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
  return claims;
}

async function expectCleanAudit(db: Database, refreshTokens: string[]) {
  const entries = await db.select().from(auditLogs);
  expect(entries.some((entry) => entry.action === "auth.login.password" && entry.outcome === "success")).toBe(true);
  const audit = JSON.stringify(entries);
  for (const token of refreshTokens) {
    const digest = createHash("sha256").update(token).digest();
    expect(audit.includes(token), "audit must omit the refresh token").toBe(false);
    expect(audit.toLowerCase().includes(digest.toString("hex")), "audit must omit the SHA-256 digest").toBe(false);
    expect(audit.includes(digest.toString("base64url")), "audit must omit the base64url digest").toBe(false);
  }
}
