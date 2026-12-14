import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, createPublicKey, verify } from "node:crypto";
import { publishUserDocument } from "@backend/documents/core/testing";
import { createSubjectFactsReader, createSubjectFactsRedisCache } from "@backend/documents/core/user/subject-facts";
import { createClientSecretAuthenticator, createClientSnapshotRuntime } from "@backend/identity/client-snapshot";
import { createSubjectAccessStore } from "@backend/identity/subject-access";
import {
  clients,
  customAttributeDefinitions,
  employments,
  organizationClosures,
  organizations,
  positions,
  users,
} from "@backend/platform/db/schema/public";
import { hashFixedWindowKeyParts } from "@backend/platform/runtime/redis/fixed-window-counter";
import {
  createOidcSigningKeys,
  createOidcTokens,
  OidcExchangeFailure,
  type OidcTokenResponse,
  OidcTokenResponseSchema,
} from "@backend/protocols/oidc/sso";
import {
  ClientSsoProtocol,
  ClientStatus,
  OidcClientType,
  OidcScope,
  OidcTokenEndpointAuthMethod,
  OrganizationLevel,
  OrganizationType,
  UserStatus,
} from "@iam/contracts-core";
import { createExclusiveRedisTestHarness } from "@iam/test-support/external-test-resources";
import { eq, sql } from "drizzle-orm";
import { expireRedisKey, ssoSigningKeyJson } from "../support/sso-testkit";
import { createBrowserRequest, createOidcRpFixture } from "./oidc-rp.fixture";

const redisHarness = createExclusiveRedisTestHarness();
const redirectUri = "https://rp.example/callback";
const origin = new URL(redirectUri).origin;
const verifier = "v".repeat(43);
const challenge = createHash("sha256").update(verifier).digest("base64url");
let fixture: Awaited<ReturnType<typeof createOidcRpFixture>>;

beforeAll(async () => {
  fixture = await createOidcRpFixture(redisHarness, redirectUri, 172_800);
}, 45_000);
afterAll(() => redisHarness.reset());

function createTokenOwner(refreshTokenGraceWindowMs: number) {
  const { db, redis, oidcNamespace, kernel } = fixture;
  const snapshots = createClientSnapshotRuntime({ db, redis });
  return createOidcTokens({
    kernel,
    clients: snapshots.client,
    credentials: createClientSecretAuthenticator(snapshots.credential),
    subjectFacts: createSubjectFactsReader({ db, cache: createSubjectFactsRedisCache(redis) }),
    signing: createOidcSigningKeys(ssoSigningKeyJson()),
    redis,
    namespace: oidcNamespace,
    tokenTtlSeconds: 3600,
    refreshTokenGraceWindowMs,
  });
}

async function setup(method: OidcTokenEndpointAuthMethod = OidcTokenEndpointAuthMethod.None, refreshEnabled = true) {
  const identity = await fixture.createIdentity({
    refreshToken: { enabled: refreshEnabled, accessTokenTtlSeconds: 120, ttlSeconds: 172_800 },
    confidentialSettings: {
      tokenEndpointAuthMethod:
        method === OidcTokenEndpointAuthMethod.ClientSecretPost
          ? method
          : OidcTokenEndpointAuthMethod.ClientSecretBasic,
    },
  });
  const clientId = method === OidcTokenEndpointAuthMethod.None ? identity.publicClientId : identity.clientId;
  const issuer = `${fixture.origins.internal}/oidc`;
  const peerIssuer = `${fixture.origins.external}/oidc`;
  const browser = createBrowserRequest();
  const login = await browser.request(`${fixture.origins.internal}/__fixture/login`, {
    method: "POST",
    headers: { "X-Fixture-Login-Key": identity.fixtureLoginKey },
  });
  expect(login.status).toBe(200);

  async function authorize(scope = "openid profile phone") {
    const parameters = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope,
      nonce: "original-nonce",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    const response = await browser.request(`${issuer}/auth?${parameters}`);
    expect(response.status).toBe(303);
    const location = response.headers.get("Location");
    if (!location) throw new Error("Expected an authorization redirect");
    const code = new URL(location).searchParams.get("code");
    if (!code) throw new Error("Fixture did not issue an authorization code");
    return code;
  }

  function exchange(parameters: Record<string, string>, secret = identity.secret, endpointIssuer = issuer) {
    const form = new URLSearchParams({ client_id: clientId, ...parameters });
    const headers = new Headers({ "Content-Type": "application/x-www-form-urlencoded", Origin: origin });
    if (method === OidcTokenEndpointAuthMethod.ClientSecretBasic) {
      headers.set("Authorization", `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}`);
    }
    if (method === OidcTokenEndpointAuthMethod.ClientSecretPost) form.set("client_secret", secret);
    return fetch(`${endpointIssuer}/token`, { method: "POST", headers, body: form });
  }
  const redeem = (code: string) =>
    exchange({ grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier });
  const refresh = (bearer: string, scope?: string, secret?: string, endpointIssuer?: string) =>
    exchange(
      { grant_type: "refresh_token", refresh_token: bearer, ...(scope === undefined ? {} : { scope }) },
      secret,
      endpointIssuer,
    );
  const userInfo = (bearer: string) =>
    fetch(`${issuer}/me`, { headers: { Authorization: `Bearer ${bearer}`, Origin: origin } });

  async function updateClient(values: Partial<Pick<typeof clients.$inferInsert, "status" | "ssoConfig">>) {
    await fixture.db.update(clients).set(values).where(eq(clients.clientCode, clientId));
    await createClientSnapshotRuntime(fixture).invalidateClient(clientId);
  }

  return { ...identity, clientId, issuer, peerIssuer, browser, authorize, redeem, refresh, userInfo, updateClient };
}

async function readTokens(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toContain("no-store");
  return OidcTokenResponseSchema.parse(await response.json());
}

function refreshBearer(tokens: OidcTokenResponse) {
  const bearer = tokens.refresh_token;
  if (!bearer) throw new Error("Expected a Refresh Token");
  expect(bearer).toMatch(/^or_[\w-]{43}$/u);
  return bearer;
}

async function expectError(response: Response, status: number, error: string) {
  expect(response.status).toBe(status);
  const body = await response.json();
  expect(body).toMatchObject({ error });
  expect(body).not.toHaveProperty("access_token");
  expect(body).not.toHaveProperty("refresh_token");
}

function resolve(issuer: string, accessToken: string) {
  const owner = createTokenOwner(5000);
  return fixture.operations.run((operation) => owner.forOperation(operation, issuer).resolveAccessToken(accessToken));
}

test("disabled refresh preserves authorization-code lifetime and rejects refresh", async () => {
  const f = await setup(OidcTokenEndpointAuthMethod.None, false);
  const value = await readTokens(await f.redeem(await f.authorize()));
  expect(value.expires_in).toBe(3600);
  expect(value).not.toHaveProperty("refresh_token");
  await expectError(await f.refresh("or_invalid"), 400, "unauthorized_client");
});

test.each(Object.values(OidcTokenEndpointAuthMethod))(
  "%s issues and rotates refresh tokens over HTTP",
  async (method) => {
    const f = await setup(method);
    const first = await readTokens(await f.redeem(await f.authorize()));
    expect(first.expires_in).toBe(120);
    const initial = await resolve(f.issuer, first.access_token);
    const secondResponse = await f.refresh(refreshBearer(first));
    expect(secondResponse.headers.get("Access-Control-Allow-Origin")).toBe(
      method === OidcTokenEndpointAuthMethod.None ? origin : null,
    );
    const second = await readTokens(secondResponse);
    const renewed = await resolve(f.issuer, second.access_token);
    const third = await readTokens(await f.refresh(refreshBearer(second)));
    const latest = await resolve(f.issuer, third.access_token);
    expect(new Set([refreshBearer(first), refreshBearer(second), refreshBearer(third)]).size).toBe(3);
    expect(renewed.observation.clientSession.instance).toBe(initial.observation.clientSession.instance);
    expect(latest.observation.clientSession.instance).toBe(initial.observation.clientSession.instance);
    expect(renewed.observation.clientSession.expiresAt).toBeGreaterThanOrEqual(
      initial.observation.clientSession.expiresAt,
    );
    expect(latest.observation.clientSession.expiresAt).toBeGreaterThanOrEqual(
      renewed.observation.clientSession.expiresAt,
    );
    expect(latest.observation.clientSession.expiresAt).toBeLessThanOrEqual(initial.observation.userSession.expiresAt);
    expect((await f.userInfo(third.access_token)).status).toBe(200);
  },
);

test("ten concurrent refresh requests get one response and can rotate again", async () => {
  const f = await setup();
  const first = await readTokens(await f.redeem(await f.authorize()));
  const retries = await Promise.all(Array.from({ length: 10 }, () => f.refresh(refreshBearer(first))));
  const [second, ...duplicates] = await Promise.all(retries.map(readTokens));
  if (!second) throw new Error("Expected a rotated response");
  expect(duplicates).toEqual(Array.from({ length: 9 }, () => second));
  const third = await readTokens(await f.refresh(refreshBearer(second)));
  expect(refreshBearer(third)).not.toBe(refreshBearer(second));
});

test.each(["next generation used", "grace expired"])(
  "replay revokes the refresh family and all tracked access tokens when %s",
  async (reason) => {
    const f = await setup();
    const first = await readTokens(await f.redeem(await f.authorize()));
    const rt1 = refreshBearer(first);
    const second = await readTokens(await f.refresh(rt1));
    let current = second;
    if (reason === "next generation used") {
      current = await readTokens(await f.refresh(refreshBearer(second)));
    } else {
      const digest = createHash("sha256").update(rt1).digest("hex");
      await expireRedisKey(fixture.redis, `${fixture.oidcNamespace}:oidc:v1:rgrace:${digest}`, 5000);
    }
    const accessTokens = new Set([first.access_token, second.access_token, current.access_token]);
    for (const token of accessTokens) {
      expect((await f.userInfo(token)).status).toBe(200);
    }
    await expectError(await f.refresh(rt1), 400, "invalid_grant");
    await expectError(await f.refresh(refreshBearer(current)), 400, "invalid_grant");
    for (const token of accessTokens) {
      await expectError(await f.userInfo(token), 401, "invalid_token");
    }
  },
);

test("code replay revokes both the access token it issued and the family's current tokens", async () => {
  const f = await setup();
  const code = await f.authorize();
  const first = await readTokens(await f.redeem(code));
  const second = await readTokens(await f.refresh(refreshBearer(first)));
  await expectError(await f.redeem(code), 400, "invalid_grant");
  await expectError(await f.userInfo(first.access_token), 401, "invalid_token");
  await expectError(await f.userInfo(second.access_token), 401, "invalid_token");
  await expectError(await f.refresh(refreshBearer(second)), 400, "invalid_grant");
});

test.each([OidcTokenEndpointAuthMethod.ClientSecretBasic, OidcTokenEndpointAuthMethod.ClientSecretPost])(
  "maintenance and %s failures leave refresh available for recovery",
  async (method) => {
    const f = await setup(method);
    const bearer = refreshBearer(await readTokens(await f.redeem(await f.authorize())));
    await f.updateClient({ status: ClientStatus.Maintenance });
    const maintenance = await f.refresh(bearer);
    expect(maintenance.headers.get("Retry-After")).toBe("3");
    await expectError(maintenance, 503, "temporarily_unavailable");
    await f.updateClient({ status: ClientStatus.Enable });
    for (let attempt = 0; attempt < 5; attempt++) {
      const invalid = await f.refresh(bearer, undefined, "wrong-secret");
      const basic = method === OidcTokenEndpointAuthMethod.ClientSecretBasic;
      expect(invalid.headers.get("WWW-Authenticate")).toBe(basic ? 'Basic realm="oidc"' : null);
      await expectError(invalid, basic ? 401 : 400, "invalid_client");
    }
    const blocked = await f.refresh(bearer);
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(blocked.headers.get("WWW-Authenticate")).toBeNull();
    await expectError(blocked, 429, "invalid_client");
    await expireRedisKey(
      fixture.redis,
      `${fixture.oidcNamespace}:client-auth-failures:${hashFixedWindowKeyParts(f.clientId, "127.0.0.1")}`,
      60_000,
    );
    expect(refreshBearer(await readTokens(await f.refresh(bearer)))).not.toBe(bearer);
  },
);

test("refresh narrows access scope per RFC 6749 §6 and refuses ungranted scope without consuming", async () => {
  const f = await setup();
  const first = await readTokens(await f.redeem(await f.authorize("openid profile")));
  const rt1 = refreshBearer(first);
  for (const scope of ["", "   ", "profile", "openid profile phone"]) {
    await expectError(await f.refresh(rt1, scope), 400, "invalid_scope");
  }
  const second = await readTokens(await f.refresh(rt1, "openid openid"));
  expect(second.scope).toBe("openid");
  const userInfo = await f.userInfo(second.access_token);
  expect(userInfo.status).toBe(200);
  expect(await userInfo.json()).toEqual({ sub: f.subjectIdentifier });
  await expectError(await f.refresh(refreshBearer(second), "openid profile phone"), 400, "invalid_scope");
  const third = await readTokens(await f.refresh(refreshBearer(second)));
  expect(third.scope).toBe("openid profile");
  expect(await (await f.userInfo(third.access_token)).json()).toMatchObject({
    sub: f.subjectIdentifier,
    preferred_username: f.username,
  });
});

test("dropping the user attributes scope on refresh preserves employment attributes", async () => {
  const f = await setup();
  const { db } = fixture;
  await db.insert(customAttributeDefinitions).values([
    { entityType: "organization", code: "floor", valueType: "number", displayName: "Floor" },
    { entityType: "position", code: "grade", valueType: "text", displayName: "Grade" },
  ]);
  const [org] = await db
    .insert(organizations)
    .values({
      orgCode: "org",
      orgName: "组织",
      path: "org",
      level: OrganizationLevel.One,
      orgType: OrganizationType.Department,
      customAttributes: { floor: 0 },
    })
    .returning({ id: organizations.id });
  const [position] = await db
    .insert(positions)
    .values({
      posCode: "position",
      posName: "岗位",
      customAttributes: { grade: "p2" },
    })
    .returning({ id: positions.id });
  if (!org || !position) throw new Error("Missing employment references");
  await db.insert(organizationClosures).values({ ancestorId: org.id, descendantId: org.id, depth: 0 });
  await db.insert(employments).values({ userId: f.userId, orgId: org.id, posId: position.id, isPrimary: true });
  await publishUserDocument(db, f.userId, "2");

  const first = await readTokens(await f.redeem(await f.authorize("openid iam:custom_attributes iam:employments")));
  const original = await (await f.userInfo(first.access_token)).json();
  expect(original).toMatchObject({
    "iam:custom_attributes": { remote: false },
    "iam:employments": [
      {
        organization: { customAttributes: { floor: 0 } },
        position: { customAttributes: { grade: "p2" } },
      },
    ],
  });
  const narrowed = await readTokens(await f.refresh(refreshBearer(first), "openid iam:employments"));
  expect(narrowed.scope).toBe("openid iam:employments");
  expect(await (await f.userInfo(narrowed.access_token)).json()).toEqual({
    sub: f.subjectIdentifier,
    "iam:employments": original["iam:employments"],
  });
});

test("a narrower grace retry cannot claim a response issued for a different scope", async () => {
  const f = await setup();
  const rt1 = refreshBearer(await readTokens(await f.redeem(await f.authorize())));
  const second = await readTokens(await f.refresh(rt1, "openid profile"));
  await expectError(await f.refresh(rt1, "openid"), 400, "invalid_grant");
  expect(await readTokens(await f.refresh(rt1, "openid profile"))).toEqual(second);
  expect((await f.userInfo(second.access_token)).status).toBe(200);
});

test("narrowing Client scopes applies on refresh and preserves scope of the first Access Token", async () => {
  const f = await setup();
  const first = await readTokens(await f.redeem(await f.authorize()));
  const rt1 = refreshBearer(first);
  await f.updateClient({
    ssoConfig: {
      protocol: ClientSsoProtocol.Oidc,
      clientType: OidcClientType.Public,
      redirectUris: [redirectUri],
      postLogoutRedirectUris: [redirectUri],
      allowedScopes: [OidcScope.OpenId],
      refreshToken: { enabled: true },
    },
  });
  const existing = await f.userInfo(first.access_token);
  expect(existing.status).toBe(200);
  expect(await existing.json()).toMatchObject({ sub: f.subjectIdentifier, preferred_username: f.username });
  await expectError(await f.refresh(rt1, "openid profile"), 400, "invalid_scope");
  const second = await readTokens(await f.refresh(rt1));
  expect(second.scope).toBe("openid");
  expect(await (await f.userInfo(second.access_token)).json()).toEqual({ sub: f.subjectIdentifier });
});

test("refreshed ID token is signed by the issuer and retains authentication claims without nonce", async () => {
  const f = await setup();
  const first = await readTokens(await f.redeem(await f.authorize()));
  const second = await readTokens(await f.refresh(refreshBearer(first), "openid profile"));
  const { token } = await resolve(f.issuer, second.access_token);
  const [header, payload, signature] = second.id_token.split(".");
  const [, originalPayload] = first.id_token.split(".");
  if (!header || !payload || !signature || !originalPayload) throw new Error("Expected signed ID Tokens");
  const firstClaims = JSON.parse(Buffer.from(originalPayload, "base64url").toString());
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
  const { alg, kid } = JSON.parse(Buffer.from(header, "base64url").toString());
  const response = await fetch(`${f.issuer}/jwks`);
  expect(response.status).toBe(200);
  const jwks = (await response.json()) as ReturnType<ReturnType<typeof createOidcSigningKeys>["jwks"]>;
  const key = jwks.keys.find((entry) => entry.kid === kid);
  if (!key) throw new Error("No published JWKS key matches the ID Token");
  expect(alg).toBe("RS256");
  expect(
    verify(
      "RSA-SHA256",
      Buffer.from(`${header}.${payload}`),
      createPublicKey({ key, format: "jwk" }),
      Buffer.from(signature, "base64url"),
    ),
  ).toBe(true);
  expect(firstClaims).toMatchObject({ nonce: "original-nonce", amr: ["pwd"] });
  expect(claims).toEqual({
    iss: f.issuer,
    aud: f.clientId,
    sub: f.subjectIdentifier,
    auth_time: firstClaims.auth_time,
    amr: firstClaims.amr,
    iat: Math.floor(token.issuedAt / 1000),
    exp: Math.floor(token.expiresAt / 1000),
    preferred_username: f.username,
    name: "Conformance User",
  });
});

test.each(["logout", "client session revocation", "disabled user", "access version change"])(
  "%s denies both active and grace-eligible refresh",
  async (reason) => {
    const f = await setup();
    const first = await readTokens(await f.redeem(await f.authorize()));
    const second = await readTokens(await f.refresh(refreshBearer(first)));
    if (reason === "logout") {
      const confirmation = await f.browser.request(`${f.issuer}/session/end`);
      expect(confirmation.status).toBe(200);
      const html = await confirmation.text();
      const xsrf = /name="xsrf" value="([^"]+)"/u.exec(html)?.[1];
      if (!xsrf) throw new Error("Expected a logout confirmation token");
      const logout = await f.browser.request(`${f.issuer}/session/end/confirm`, {
        method: "POST",
        body: new URLSearchParams({ xsrf, logout: "yes" }),
      });
      expect(logout.status).toBe(303);
    } else if (reason === "client session revocation") {
      const owner = createTokenOwner(5000);
      const result = await fixture.operations.run(async (operation) => {
        const { observation } = await owner.forOperation(operation, f.issuer).resolveAccessToken(second.access_token);
        return fixture.kernel.forOperation(operation).revokeObservedClientSession(observation);
      });
      expect(result.status).toBe("terminated");
    } else {
      await fixture.db
        .update(users)
        .set(
          reason === "disabled user"
            ? { status: UserStatus.Disable }
            : { accessVersion: sql`${users.accessVersion} + 1` },
        )
        .where(eq(users.subjectIdentifier, f.subjectIdentifier));
      await createSubjectAccessStore(fixture).invalidate(f.subjectIdentifier);
    }
    await expectError(await f.refresh(refreshBearer(first)), 400, "invalid_grant");
    await expectError(await f.refresh(refreshBearer(second)), 400, "invalid_grant");
    await expectError(await f.userInfo(second.access_token), 401, "invalid_token");
  },
);

test("peer issuer cannot rotate or revoke a refresh family and UserInfo rejects refresh bearers", async () => {
  const f = await setup();
  const rt1 = refreshBearer(await readTokens(await f.redeem(await f.authorize())));
  await expectError(await f.refresh(rt1, undefined, undefined, f.peerIssuer), 400, "invalid_grant");
  await expectError(await f.userInfo(rt1), 401, "invalid_token");
  const rt2 = refreshBearer(await readTokens(await f.refresh(rt1)));
  const rt3 = refreshBearer(await readTokens(await f.refresh(rt2)));
  await expectError(await f.refresh(rt1, undefined, undefined, f.peerIssuer), 400, "invalid_grant");
  expect(refreshBearer(await readTokens(await f.refresh(rt3)))).not.toBe(rt3);
});

test.each([0, 5000])(
  "delivery failure with %i ms grace compensates or allows exact recovery",
  async (graceWindowMs) => {
    const f = await setup();
    const first = await readTokens(await f.redeem(await f.authorize()));
    const initial = await resolve(f.issuer, first.access_token);
    const owner = createTokenOwner(graceWindowMs);
    const refresh = <T>(refreshToken: string, deliver: (value: OidcTokenResponse) => T) =>
      fixture.operations.run((operation) =>
        owner
          .forOperation(operation, f.issuer)
          .exchange(
            { clientId: f.clientId, authentication: "none", grantType: "refresh_token", refreshToken },
            deliver,
          ),
      );
    let prepared: OidcTokenResponse | undefined;
    let failure: unknown;
    try {
      await refresh(refreshBearer(first), (value) => {
        prepared = value;
        throw new Error("Delivery unavailable");
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(OidcExchangeFailure);
    if (!prepared) throw new Error("Refresh did not reach delivery");
    if (graceWindowMs > 0) {
      expect(failure).toMatchObject({ effect: { kind: "refresh_delivery_retriable" } });
      const recovered = await readTokens(await f.refresh(refreshBearer(first)));
      expect(recovered).toEqual(prepared);
      const { observation } = await resolve(f.issuer, recovered.access_token);
      expect(observation.clientSession.expiresAt).toBe(observation.userSession.expiresAt);
      expect(observation.clientSession.expiresAt).toBeGreaterThan(initial.observation.clientSession.expiresAt);
    } else {
      expect(failure).toMatchObject({ effect: { kind: "refresh_family_compensated", familyStatus: "revoked" } });
      await expectError(await f.refresh(refreshBearer(prepared)), 400, "invalid_grant");
      await expectError(await f.userInfo(prepared.access_token), 401, "invalid_token");
      await expectError(await f.userInfo(first.access_token), 401, "invalid_token");
    }
  },
);

test("duplicate refresh with zero grace revokes the current family", async () => {
  const f = await setup();
  const first = await readTokens(await f.redeem(await f.authorize()));
  const owner = createTokenOwner(0);
  const refresh = (refreshToken: string) =>
    fixture.operations.run((operation) =>
      owner
        .forOperation(operation, f.issuer)
        .exchange(
          { clientId: f.clientId, authentication: "none", grantType: "refresh_token", refreshToken },
          (value) => value,
        ),
    );
  const second = await refresh(refreshBearer(first));
  let failure: unknown;
  try {
    await refresh(refreshBearer(first));
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(OidcExchangeFailure);
  expect(failure).toMatchObject({ effect: { kind: "replay_family_revoked", status: "revoked" } });
  await expectError(await f.refresh(refreshBearer(second)), 400, "invalid_grant");
  await expectError(await f.userInfo(second.access_token), 401, "invalid_token");
});

test("authorization code delivery failure compensates both issued tokens", async () => {
  const f = await setup();
  const owner = createTokenOwner(5000);
  const code = await f.authorize();
  let prepared: OidcTokenResponse | undefined;
  let failure: unknown;
  try {
    await fixture.operations.run((operation) =>
      owner.forOperation(operation, f.issuer).exchange(
        {
          clientId: f.clientId,
          authentication: "none",
          grantType: "authorization_code",
          code,
          redirectUri,
          codeVerifier: verifier,
        },
        (value) => {
          prepared = value;
          throw new Error("Delivery unavailable");
        },
      ),
    );
  } catch (error) {
    failure = error;
  }
  if (!prepared) throw new Error("Code exchange did not reach delivery");
  expect(failure).toBeInstanceOf(OidcExchangeFailure);
  expect(failure).toMatchObject({ effect: { kind: "refresh_family_compensated", familyStatus: "removed" } });
  await expectError(await f.refresh(refreshBearer(prepared)), 400, "invalid_grant");
  await expectError(await f.userInfo(prepared.access_token), 401, "invalid_token");
});

test("refresh preserves original auth_time and amr after in-place root reauthentication", async () => {
  const f = await setup();
  const first = await readTokens(await f.redeem(await f.authorize()));
  const [, firstPayload] = first.id_token.split(".");
  if (!firstPayload) throw new Error("Expected signed ID Token");
  const originalClaims = JSON.parse(Buffer.from(firstPayload, "base64url").toString()) as {
    auth_time: number;
    amr?: string[];
  };

  await Bun.sleep(1_100);
  await fixture.operations.run(async (operation) => {
    const sessions = fixture.kernel.forOperation(operation);
    const listed = await sessions.listSessions({
      kind: "userSession",
      subjectIdentifier: f.subjectIdentifier,
      offset: 0,
      limit: 10,
    });
    const rootRecord = listed.records[0];
    if (!rootRecord || rootRecord.kind !== "userSession") throw new Error("Expected active userSession");
    const resolved = await sessions.resolveUserSessionById(rootRecord.userSessionId);
    if (resolved.status !== "resolved") throw new Error("Expected resolved userSession");
    const reauth = await sessions.reauthenticateObservedUserSession(resolved.value, ["sms"]);
    expect(reauth.status).toBe("reauthenticated");
    if (reauth.status !== "reauthenticated") throw new Error("Expected reauthenticated userSession");
    expect(Math.floor(reauth.value.userSession.authTime / 1000)).toBeGreaterThan(originalClaims.auth_time);
  });

  const second = await readTokens(await f.refresh(refreshBearer(first)));
  const [, secondPayload] = second.id_token.split(".");
  if (!secondPayload) throw new Error("Expected refreshed ID Token");
  const refreshedClaims = JSON.parse(Buffer.from(secondPayload, "base64url").toString()) as {
    auth_time: number;
    amr?: string[];
    nonce?: string;
  };
  expect(refreshedClaims.auth_time).toBe(originalClaims.auth_time);
  expect(refreshedClaims.amr).toEqual(originalClaims.amr);
  expect(refreshedClaims.nonce).toBeUndefined();
});

test("replaying an authorization code at a peer issuer does not revoke the original issuer's tokens or refresh family", async () => {
  const f = await setup();
  const code = await f.authorize();
  const first = await readTokens(await f.redeem(code));
  const peerReplay = await fetch(`${f.peerIssuer}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: origin },
    body: new URLSearchParams({
      client_id: f.clientId,
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }),
  });
  await expectError(peerReplay, 400, "invalid_grant");
  expect((await f.userInfo(first.access_token)).status).toBe(200);
  const refreshed = await readTokens(await f.refresh(refreshBearer(first)));
  expect((await f.userInfo(refreshed.access_token)).status).toBe(200);
});

test("legacy code tombstone without issuer still blocks cross-issuer access-token revocation", async () => {
  const f = await setup();
  const code = await f.authorize();
  const first = await readTokens(await f.redeem(code));

  // Simulate a pre-upgrade code-used tombstone that omitted the issuer field.
  const keys = await fixture.redis.keys(`${fixture.oidcNamespace}:oidc:v1:code-used:*`);
  expect(keys.length).toBeGreaterThan(0);
  for (const key of keys) {
    const raw = await fixture.redis.get(key);
    if (!raw) continue;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if ("issuer" in parsed || "refreshFamilyId" in parsed) {
      delete parsed.issuer;
      delete parsed.refreshFamilyId;
      const pttl = await fixture.redis.pttl(key);
      if (pttl > 0) await fixture.redis.set(key, JSON.stringify(parsed), "PX", pttl);
    }
  }

  const peerReplay = await fetch(`${f.peerIssuer}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: origin },
    body: new URLSearchParams({
      client_id: f.clientId,
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }),
  });
  await expectError(peerReplay, 400, "invalid_grant");
  expect((await f.userInfo(first.access_token)).status).toBe(200);

  const sameIssuerReplay = await f.redeem(code);
  await expectError(sameIssuerReplay, 400, "invalid_grant");
  await expectError(await f.userInfo(first.access_token), 401, "invalid_token");
});

test("reordered equivalent OIDC scopes converge on the same grace response", async () => {
  const f = await setup();
  const first = await readTokens(await f.redeem(await f.authorize("openid profile phone")));
  const rotated = await readTokens(await f.refresh(refreshBearer(first), "openid profile"));
  const reorderedRetry = await readTokens(await f.refresh(refreshBearer(first), "profile openid"));
  expect(reorderedRetry).toEqual(rotated);
});

test("client overriding only refresh ttlSeconds caps effective access token expires_in", async () => {
  const identity = await fixture.createIdentity({
    refreshToken: { enabled: true, ttlSeconds: 20 },
  });
  const issuer = `${fixture.origins.internal}/oidc`;
  const browser = createBrowserRequest();
  expect(
    (
      await browser.request(`${fixture.origins.internal}/__fixture/login`, {
        method: "POST",
        headers: { "X-Fixture-Login-Key": identity.fixtureLoginKey },
      })
    ).status,
  ).toBe(200);
  const auth = await browser.request(
    `${issuer}/auth?${new URLSearchParams({
      client_id: identity.publicClientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "openid profile",
      code_challenge: challenge,
      code_challenge_method: "S256",
    })}`,
  );
  const code = new URL(auth.headers.get("Location") ?? "").searchParams.get("code");
  if (!code) throw new Error("Expected authorization code");
  const initial = await readTokens(
    await fetch(`${issuer}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: origin },
      body: new URLSearchParams({
        client_id: identity.publicClientId,
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }),
    }),
  );
  expect(initial.expires_in).toBeLessThanOrEqual(20);
  const refreshed = await readTokens(
    await fetch(`${issuer}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: origin },
      body: new URLSearchParams({
        client_id: identity.publicClientId,
        grant_type: "refresh_token",
        refresh_token: refreshBearer(initial),
      }),
    }),
  );
  expect(refreshed.expires_in).toBeLessThanOrEqual(20);
});
