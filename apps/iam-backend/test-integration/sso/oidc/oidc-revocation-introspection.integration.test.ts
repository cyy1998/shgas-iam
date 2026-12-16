import { expect, test } from "bun:test";
import { refreshTokenFamilies } from "@backend/platform/db/schema/public";
import { seedUser, useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { OidcIntrospectionResponseSchema, OidcTokenResponseSchema } from "@backend/protocols/oidc/sso";
import { ClientSsoProtocol, ClientStatus, OidcClientType, OidcScope } from "@iam/contracts-core";
import { useExclusiveRedisTestHarness } from "@iam/test-support/bun-redis";
import { eq, sql } from "drizzle-orm";
import { oidcFixture } from "../support/sso-testkit";

const redis = useExclusiveRedisTestHarness();
const postgres = useDrizzlePostgresTestHarness({ client: { max: 1 } });
const origin = "https://rp.example";
const secret = "current secret:+";
const tokenPair = OidcTokenResponseSchema.required({ refresh_token: true });
type Method = "client_secret_basic" | "client_secret_post" | "none";
type OidcRequest = Awaited<ReturnType<typeof oidcFixture>>["request"];

function client(request: OidcRequest, clientId: string, method: Method, password = secret) {
  function post(path: string, fields: Record<string, string> | URLSearchParams) {
    const body = new URLSearchParams(fields);
    const headers: Record<string, string> = { Origin: origin };
    if (method === "client_secret_basic") {
      headers.Authorization = `Basic ${btoa(`${encodeURIComponent(clientId)}:${encodeURIComponent(password)}`)}`;
    } else {
      body.set("client_id", clientId);
      if (method === "client_secret_post") body.set("client_secret", password);
    }
    return request(path, { method: "POST", headers, body });
  }
  async function revoke(token: string, hint?: string) {
    const response = await post("/oidc/revoke", { token, ...(hint && { token_type_hint: hint }) });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
    return response;
  }
  async function introspect(token: string) {
    const response = await post("/oidc/introspect", { token });
    expect(response.status).toBe(200);
    return OidcIntrospectionResponseSchema.parse(await response.json());
  }
  return { post, introspect, revoke };
}

async function setup(method: Method = "client_secret_basic") {
  const f = await oidcFixture({ ...redis(), db: postgres().db }, { withTokens: true });
  await f.setClient((value) => {
    if (value.ssoConfig?.protocol !== ClientSsoProtocol.Oidc) throw new Error("Expected OIDC configuration");
    return {
      ...value,
      ssoConfig: {
        ...value.ssoConfig,
        clientType: method === "none" ? OidcClientType.Public : OidcClientType.Confidential,
        refreshToken: { enabled: true },
      },
    };
  });
  await f.login();
  const owner = client(f.request, f.clientId, method);
  async function exchange(fields: Record<string, string>) {
    const response = await owner.post("/oidc/token", fields);
    expect(response.status).toBe(200);
    return tokenPair.parse(await response.json());
  }
  async function issue(scope?: string) {
    const auth = await f.authorize(scope ? { scope } : undefined);
    expect(auth.status).toBe(303);
    const location = auth.headers.get("Location");
    if (!location) throw new Error("Expected callback redirect");
    const code = new URL(location).searchParams.get("code");
    if (!code) throw new Error("Expected authorization code");
    return exchange({
      grant_type: "authorization_code",
      code,
      redirect_uri: `${origin}/callback`,
      code_verifier: "v".repeat(43),
    });
  }
  const refresh = (token: string) => exchange({ grant_type: "refresh_token", refresh_token: token });
  const me = (token: string) => f.request("/oidc/me", { headers: { Authorization: `Bearer ${token}` } });
  return { ...f, ...owner, issue, refresh, me };
}

function expectPrivate(response: Response) {
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Pragma")).toBe("no-cache");
  expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(response.headers.get("Access-Control-Expose-Headers")).toBe("Retry-After, WWW-Authenticate");
}

test("discovery advertises public revocation and confidential introspection", async () => {
  const f = await setup();
  const response = await f.request("/oidc/.well-known/openid-configuration");
  expect(await response.json()).toMatchObject({
    revocation_endpoint: `${f.issuer}/revoke`,
    revocation_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
    introspection_endpoint: `${f.issuer}/introspect`,
    introspection_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
  });
});

test.each(["client_secret_basic", "client_secret_post"] as const)(
  "%s introspects both token types and revokes only the specified access token",
  async (method) => {
    const f = await setup(method);
    const pair = await f.issue();
    const sibling = await f.issue();
    const record = await f.oidcState.readToken(pair.access_token);
    if (!record?.refreshFamilyId) throw new Error("Expected access token with a refresh family");
    const [family] = await f.scope.db
      .select()
      .from(refreshTokenFamilies)
      .where(eq(refreshTokenFamilies.id, record.refreshFamilyId));
    if (!family) throw new Error("Expected refresh family");
    const claims = {
      active: true as const,
      sub: f.subjectIdentifier,
      client_id: f.clientId,
      aud: f.clientId,
      scope: "openid profile",
      iss: f.issuer,
    };
    const response = await f.post("/oidc/introspect", { token: pair.access_token, token_type_hint: "refresh_token" });
    expect(response.status).toBe(200);
    expectPrivate(response);
    expect(response.headers.has("Access-Control-Allow-Origin")).toBe(false);
    expect(await response.json()).toEqual({
      ...claims,
      token_type: "Bearer",
      jti: record.id,
      iat: Math.floor(record.issuedAt / 1000),
      exp: Math.floor(record.expiresAt / 1000),
    });
    const refreshClaims = {
      ...claims,
      token_type: "refresh_token" as const,
      jti: family.id,
      iat: Math.floor(family.createdAt.getTime() / 1000),
      exp: Math.floor(family.expiresAt.getTime() / 1000),
    };
    expect(await f.introspect(pair.refresh_token)).toEqual(refreshClaims);
    const revoked = await f.revoke(pair.access_token, "unknown_type");
    expectPrivate(revoked);
    expect(revoked.headers.get("Vary")).toContain("Origin");
    expect(revoked.headers.has("Access-Control-Allow-Origin")).toBe(false);
    expect(await f.introspect(pair.access_token)).toEqual({ active: false });
    expect((await f.me(pair.access_token)).status).toBe(401);
    await f.revoke(pair.access_token);
    expect(await f.introspect(pair.refresh_token)).toEqual(refreshClaims);
    expect((await f.me(sibling.access_token)).status).toBe(200);
    expect((await f.authorize()).status).toBe(303);
  },
);

test("HTTP access token introspection reuses the SessionKernel prepared statement on the same connection", async () => {
  const f = await setup();
  const pair = await f.issue();
  const plans = () =>
    f.scope.db.execute<{ name: string; uses: number }>(sql`
      SELECT name, (custom_plans + generic_plans)::int AS uses
      FROM pg_prepared_statements
      WHERE strpos(statement, ${"session_kernel_verify_oidc_access_token_for_client"}) > 0
    `);
  const [before] = await plans();
  expect(await f.introspect(pair.access_token)).toMatchObject({ active: true });
  const [first] = await plans();
  if (!first) throw new Error("Expected prepared OIDC access token verification query");
  expect(first.uses).toBe((before?.uses ?? 0) + 1);
  expect(await f.introspect(`oa_${"x".repeat(43)}`)).toEqual({ active: false });
  expect([...(await plans())]).toEqual([{ name: first.name, uses: first.uses + 1 }]);
});

test.each(["previous", "current"])(
  "revoking the %s refresh token revokes the family and all its access tokens",
  async (generation) => {
    const f = await setup();
    const first = await f.issue();
    const second = await f.refresh(first.refresh_token);
    const sibling = await f.issue();
    expect(await f.introspect(first.access_token)).toMatchObject({ active: true });
    expect(await f.introspect(second.access_token)).toMatchObject({ active: true });
    await f.revoke(generation === "previous" ? first.refresh_token : second.refresh_token, "access_token");
    expect(await f.introspect(second.refresh_token)).toEqual({ active: false });
    for (const token of [first.access_token, second.access_token]) {
      expect(await f.introspect(token)).toEqual({ active: false });
      expect((await f.me(token)).status).toBe(401);
    }
    const refresh = await f.post("/oidc/token", { grant_type: "refresh_token", refresh_token: second.refresh_token });
    expect(refresh.status).toBe(400);
    expect(await refresh.json()).toMatchObject({ error: "invalid_grant" });
    expect(await f.introspect(sibling.refresh_token)).toMatchObject({ active: true });
    expect((await f.me(sibling.access_token)).status).toBe(200);
  },
);

test("introspecting used and replayed refresh tokens never revokes the current family", async () => {
  const f = await setup();
  const first = await f.issue();
  const second = await f.refresh(first.refresh_token);
  expect(await f.introspect(first.refresh_token)).toEqual({ active: false });
  const third = await f.refresh(second.refresh_token);
  expect(await f.introspect(first.refresh_token)).toEqual({ active: false });
  expect(await f.introspect(second.refresh_token)).toEqual({ active: false });
  expect(await f.introspect(third.refresh_token)).toMatchObject({ active: true });
  expect((await f.me(first.access_token)).status).toBe(200);
  await f.refresh(third.refresh_token);
});

test("public SPA revokes access and refresh tokens with CORS but cannot introspect", async () => {
  const f = await setup("none");
  const first = await f.issue();
  const preflight = await f.request("/oidc/revoke", {
    method: "OPTIONS",
    headers: { Origin: origin, "Access-Control-Request-Method": "POST" },
  });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(origin);
  expect(preflight.headers.get("Access-Control-Allow-Methods")).toBe("POST");
  const unregistered = await f.request("/oidc/revoke", {
    method: "POST",
    headers: { Origin: "https://unregistered.example" },
    body: new URLSearchParams({ client_id: f.clientId, token: "unknown" }),
  });
  expect(unregistered.headers.has("Access-Control-Allow-Origin")).toBe(false);
  for (const body of [
    new URLSearchParams({ token: first.access_token }),
    new URLSearchParams({ token: first.access_token, client_id: f.clientId }),
  ]) {
    const response = await f.request("/oidc/introspect", { method: "POST", body });
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe('Basic realm="oidc"');
    expect(await response.json()).toMatchObject({ error: "invalid_client" });
  }
  const revokedAccess = await f.revoke(first.access_token);
  expect((await f.me(first.access_token)).status).toBe(401);
  const second = await f.refresh(first.refresh_token);
  const revokedRefresh = await f.revoke(second.refresh_token);
  expect((await f.me(second.access_token)).status).toBe(401);
  for (const response of [revokedAccess, revokedRefresh]) {
    expectPrivate(response);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(origin);
    expect(response.headers.get("Vary")).toContain("Origin");
  }
});

test("unknown and malformed tokens disclose no claims and revoke idempotently", async () => {
  const f = await setup();
  for (const token of ["malformed", "oa_short", `oa_${"x".repeat(43)}`, `or_${"x".repeat(43)}`]) {
    await f.revoke(token);
    expect(await f.introspect(token)).toEqual({ active: false });
  }
});

test("another client or issuer cannot inspect or revoke either token", async () => {
  const f = await setup();
  const pair = await f.issue();
  f.addClient("other-client");
  const peer = f.startIssuer("https://peer.example/oidc");
  for (const other of [
    client(f.request, "other-client", "client_secret_post"),
    client(peer.request, f.clientId, "client_secret_basic"),
  ]) {
    for (const token of [pair.access_token, pair.refresh_token]) {
      expect(await other.introspect(token)).toEqual({ active: false });
      await other.revoke(token);
      expect(await f.introspect(token)).toMatchObject({ active: true });
    }
  }
  expect((await f.me(pair.access_token)).status).toBe(200);
  await f.refresh(pair.refresh_token);
});

test("subject access denial hides both token types without revoking them", async () => {
  const f = await setup();
  const pair = await f.issue();
  const other = await seedUser(f.scope.db);
  await f.operations.run(async (operation) => {
    await operation.acquireForLogin(other.subjectIdentifier);
    const tokens = f.oidcTokens?.forOperation(operation, f.issuer);
    if (!tokens) throw new Error("Expected OIDC token service");
    for (const token of [pair.access_token, pair.refresh_token]) {
      const result = await tokens.introspect({
        authentication: "client_secret_post",
        clientId: f.clientId,
        clientIp: "127.0.0.1",
        clientSecret: secret,
        token,
      });
      expect(result).toEqual({ active: false });
    }
  });
  expect(await f.introspect(pair.access_token)).toMatchObject({ active: true });
  expect(await f.introspect(pair.refresh_token)).toMatchObject({ active: true });
});

test.each(["logout", "disabled", "accessVersion"])(
  "the first introspection after %s rejects both token types",
  async (change) => {
    const f = await setup();
    const { access_token, refresh_token } = await f.issue();
    for (const token of [access_token, refresh_token])
      expect(await f.introspect(token)).toMatchObject({ active: true });
    if (change === "logout") {
      const confirm = await f.request("/oidc/session/end");
      const xsrf = /name="xsrf" value="([^"]+)"/u.exec(await confirm.text())?.[1];
      if (!xsrf) throw new Error("Expected logout confirmation");
      const logout = await f.request("/oidc/session/end/confirm", {
        method: "POST",
        body: new URLSearchParams({ xsrf, logout: "yes" }),
      });
      expect(logout.status).toBe(303);
    } else if (change === "disabled") {
      await f.scope.setPermission(f.subjectIdentifier, "disabled");
    } else {
      await f.scope.bumpVersion(f.subjectIdentifier);
    }
    expect(await f.introspect(access_token)).toEqual({ active: false });
    expect(await f.introspect(refresh_token)).toEqual({ active: false });
  },
);

async function expectUnavailable(response: Response, status: 429 | 503) {
  expect(response.status).toBe(status);
  expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
  expect(response.headers.has("WWW-Authenticate")).toBe(false);
  expect(await response.json()).toMatchObject({ error: "temporarily_unavailable" });
}

test.each(["/oidc/revoke", "/oidc/introspect"])(
  "%s authenticates before validating the token and respects client status",
  async (path) => {
    const f = await setup();
    const bad = client(f.request, f.clientId, "client_secret_basic", "incorrect");
    const unauthorized = await bad.post(path, {});
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("WWW-Authenticate")).toBe('Basic realm="oidc"');
    expect(await unauthorized.json()).toMatchObject({ error: "invalid_client" });
    for (const fields of ["", "token=", "token=a&token=b", "token=a&token_type_hint=b&token_type_hint=c"]) {
      const response = await f.post(path, new URLSearchParams(fields));
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "invalid_request" });
    }
    await f.setClient((value) => ({ ...value, status: ClientStatus.Maintenance }));
    await expectUnavailable(await f.post(path, { token: "unknown" }), 503);
    await f.setClient((value) => ({ ...value, status: ClientStatus.Disable }));
    const disabled = await f.post(path, { token: "unknown" });
    expect(disabled.status).toBe(400);
    expect(await disabled.json()).toMatchObject({ error: "unauthorized_client" });
  },
);

test.each(["/oidc/revoke", "/oidc/introspect"])(
  "%s clears failures on success and observes the shared client/IP rate limit",
  async (path) => {
    const f = await setup();
    const invalid = client(f.request, f.clientId, "client_secret_basic", "incorrect");
    const valid = client(f.request, f.clientId, "client_secret_post");
    const fields = { token: "unknown" };
    expect((await invalid.post(path, fields)).status).toBe(401);
    expect((await valid.post(path, fields)).status).toBe(200);
    for (let attempt = 0; attempt < 5; attempt++) {
      expect((await invalid.post("/oidc/token", { grant_type: "authorization_code" })).status).toBe(401);
    }
    await expectUnavailable(await valid.post(path, fields), 429);
  },
);

test.each(["/oidc/revoke", "/oidc/introspect"])(
  "%s returns a retryable failure for either token store outage",
  async (path) => {
    const f = await setup();
    const pair = await f.issue();
    f.scope.setUnavailable(true);
    await expectUnavailable(await f.post(path, { token: pair.access_token }), 503);
    f.scope.setUnavailable(false);
    f.oidcState.failQuery("refresh_token");
    await expectUnavailable(await f.post(path, { token: pair.refresh_token }), 503);
    expect(await f.introspect(pair.access_token)).toMatchObject({ active: true });
    expect(await f.introspect(pair.refresh_token)).toMatchObject({ active: true });
  },
);

test("refresh token introspection reflects narrowed allowedScopes and disabled refresh policy", async () => {
  const f = await setup();
  const pair = await f.issue("openid profile");
  expect(await f.introspect(pair.refresh_token)).toMatchObject({ active: true, scope: "openid profile" });

  await f.setClient((value) => ({
    ...value,
    ssoConfig:
      value.ssoConfig?.protocol === ClientSsoProtocol.Oidc
        ? { ...value.ssoConfig, allowedScopes: [OidcScope.OpenId] }
        : value.ssoConfig,
  }));
  expect(await f.introspect(pair.refresh_token)).toMatchObject({ active: true, scope: "openid" });

  await f.setClient((value) => ({
    ...value,
    ssoConfig:
      value.ssoConfig?.protocol === ClientSsoProtocol.Oidc
        ? { ...value.ssoConfig, allowedScopes: [OidcScope.OpenId, OidcScope.Profile], refreshToken: { enabled: false } }
        : value.ssoConfig,
  }));
  expect(await f.introspect(pair.refresh_token)).toEqual({ active: false });
  await f.revoke(pair.refresh_token);
  expect((await f.me(pair.access_token)).status).toBe(401);
});
