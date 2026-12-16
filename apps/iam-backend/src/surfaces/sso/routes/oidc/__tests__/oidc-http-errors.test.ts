import { expect, test } from "bun:test";
import { createSubjectAccessOperations } from "@backend/identity/subject-access";
import { OidcExchangeFailure, OidcProtocolError, OidcStateUnavailableError } from "@backend/protocols/oidc/sso";
import { createOidcHttpRouter } from "@backend/surfaces/sso/routes/oidc/oidc.http";
import { Hono } from "hono";

const options = {
  authorization: {
    discovery() {
      throw new Error("unexpected");
    },
    forOperation() {
      throw new Error("redis://secret@internal/private");
    },
  },
  operations: createSubjectAccessOperations({
    store: {
      read: async () => {
        throw new Error("unexpected");
      },
    },
  }),
  issuer: "https://iam.example/oidc",
  loginEndpoint: "/login",
  secureCookies: true,
} satisfies Parameters<typeof createOidcHttpRouter>[0];

test.each([
  "/oidc",
  "https://iam.example/oidc/",
  "https://iam.example/oidc?",
  "https://iam.example/oidc#",
  "https://user@iam.example/oidc",
  "https://:password@iam.example/oidc",
  "ftp://iam.example/oidc",
])("OIDC HTTP rejects invalid issuer %s during router creation", (issuer) => {
  expect(() => createOidcHttpRouter({ ...options, issuer })).toThrow("OIDC issuer must be an HTTP(S) URL");
});

test("OIDC HTTP uses the normalized configured issuer as the UserInfo realm", async () => {
  const router = createOidcHttpRouter({
    ...options,
    issuer: "HTTPS://IAM.EXAMPLE:443/oidc",
    userInfo: {
      forOperation() {
        throw new Error("unexpected");
      },
    },
  });
  const headers = { Host: "another.example" };
  const missing = await router.request("/me", { headers });
  expect(missing.status).toBe(401);
  expect(await missing.text()).toBe("");
  expect(missing.headers.get("Access-Control-Expose-Headers")).toBe("Retry-After, WWW-Authenticate");
  expect(missing.headers.get("WWW-Authenticate")).toBe('Bearer realm="https://iam.example/oidc"');
  const invalid = await router.request("/me?access_token=unused", { headers });
  expect(invalid.status).toBe(400);
  expect(invalid.headers.get("WWW-Authenticate")).toBe(
    'Bearer realm="https://iam.example/oidc", error="invalid_request"',
  );
});

test("OIDC HTTP reports safe protocol and dependency failure classifications without request secrets", async () => {
  const failures: unknown[] = [];
  const router = createOidcHttpRouter({
    ...options,
    reportProtocolFailure: (failure) => failures.push(failure),
  });
  const traceId = "1234567890abcdef1234567890abcdef";
  const headers = {
    "X-Request-Id": "oidc-error-request",
    traceparent: `00-${traceId}-1234567890abcdef-01`,
  };
  const protocol = await router.request("/auth?state=secret-state", {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: "{}",
  });
  expect(protocol.status).toBe(400);
  expect(protocol.headers.get("X-Request-Id")).toBe("oidc-error-request");
  const unavailable = await router.request("/auth?client_id=secret-client&state=secret-state", { headers });
  expect(unavailable.status).toBe(503);
  expect(unavailable.headers.get("Access-Control-Expose-Headers")).toBe("Retry-After, WWW-Authenticate");
  expect(unavailable.headers.get("Retry-After")).toBe("3");
  const app = new Hono().route("/oidc", router);
  const retiredQr = await app.request(
    "/oidc/wechat-qr/secret-qr-request-handle/complete?oidcReturn=secret-oidc-return",
    { method: "POST", headers: { "X-Request-Id": "oidc-qr-error-request" } },
  );
  expect(retiredQr.status).toBe(404);
  expect(failures).toEqual([
    {
      requestId: "oidc-error-request",
      traceId,
      errorCode: "invalid_request",
      outcome: "protocol",
      path: "/auth",
      statusCode: 400,
    },
    {
      requestId: "oidc-error-request",
      traceId,
      errorCode: "temporarily_unavailable",
      outcome: "unavailable",
      path: "/auth",
      statusCode: 503,
    },
  ]);
  expect(JSON.stringify(failures)).not.toContain("secret");
  const body = await unavailable.text();
  expect(body).not.toContain("redis");
  expect(body).not.toContain("secret");
});

test.each([
  new Error("Dependency unavailable"),
  new OidcProtocolError("temporarily_unavailable", "Dependency unavailable", 503),
])("OIDC HTTP uses the configured Retry-After for %p", async (failure) => {
  const router = createOidcHttpRouter({
    ...options,
    retryAfterSeconds: 11,
    authorization: {
      ...options.authorization,
      forOperation() {
        throw failure;
      },
    },
  });
  const response = await router.request("/auth");
  expect(response.status).toBe(503);
  expect(response.headers.get("Retry-After")).toBe("11");
});

type TokenPorts = NonNullable<Parameters<typeof createOidcHttpRouter>[0]["tokens"]>;
type TokenOperations = ReturnType<TokenPorts["forOperation"]>;
type TokenInput = Parameters<TokenOperations["exchange"]>[0];

async function unexpected(): Promise<never> {
  throw new Error("Unexpected token operation");
}

function tokenRoute(
  exchange: TokenOperations["exchange"] = unexpected,
  actions: Partial<Pick<TokenOperations, "revoke" | "introspect">> = {},
) {
  return {
    jwks: () => ({ keys: [] }),
    discovery: () => ({
      token_endpoint: `${options.issuer}/token`,
      jwks_uri: `${options.issuer}/jwks`,
      token_endpoint_auth_methods_supported: [],
      revocation_endpoint: `${options.issuer}/revoke`,
      revocation_endpoint_auth_methods_supported: [],
      introspection_endpoint: `${options.issuer}/introspect`,
      introspection_endpoint_auth_methods_supported: [],
      id_token_signing_alg_values_supported: ["RS256"],
    }),
    forOperation: () => ({
      exchange,
      resolveAccessToken: unexpected,
      revoke: unexpected,
      introspect: unexpected,
      ...actions,
    }),
  } satisfies TokenPorts;
}

test.each(["authorization_code", "refresh_token"])(
  "OIDC HTTP reports the client auth rate limit on %s",
  async (grantType) => {
    const reports: unknown[] = [];
    const router = createOidcHttpRouter({
      ...options,
      tokens: tokenRoute(async () => {
        throw new OidcProtocolError(
          "temporarily_unavailable",
          "Client authentication rate limit exceeded; retry after indicated delay",
          429,
          undefined,
          false,
          "client_auth_rate_limited",
          19,
        );
      }),
      reportProtocolFailure: (failure) => reports.push(failure),
    });
    const response = await router.request("/token", {
      method: "POST",
      headers: { Authorization: `Basic ${btoa("rp:secret")}`, "X-Forwarded-For": "192.0.2.10" },
      body: new URLSearchParams({ grant_type: grantType }),
    });
    expect(response.status).toBe(429);
    expect(response.headers.get("Access-Control-Expose-Headers")).toBe("Retry-After, WWW-Authenticate");
    expect(response.headers.get("Retry-After")).toBe("19");
    expect(response.headers.get("WWW-Authenticate")).toBeNull();
    expect(await response.json()).toEqual({
      error: "temporarily_unavailable",
      error_description: "Client authentication rate limit exceeded; retry after indicated delay",
    });
    expect(reports).toEqual([
      expect.objectContaining({
        errorCode: "temporarily_unavailable",
        reason: "client_auth_rate_limited",
        outcome: "protocol",
        statusCode: 429,
      }),
    ]);
  },
);

test.each(["client_secret_basic", "client_secret_post"] as const)(
  "OIDC HTTP forwards the client IP and credentials for %s",
  async (authentication) => {
    const calls: TokenInput[] = [];
    const router = createOidcHttpRouter({
      ...options,
      tokens: tokenRoute(async (input) => {
        calls.push(input);
        throw new OidcProtocolError("invalid_grant", "Authorization grant is invalid");
      }),
    });
    const headers = new Headers({ "X-Forwarded-For": "192.0.2.10, 192.0.2.11" });
    const body = new URLSearchParams({ client_id: "rp", grant_type: "authorization_code" });
    if (authentication === "client_secret_basic") headers.set("Authorization", `Basic ${btoa("rp:secret")}`);
    else body.set("client_secret", "secret");
    const response = await router.request("/token", { method: "POST", headers, body });
    expect(response.status).toBe(400);
    expect(calls).toEqual([
      expect.objectContaining({ authentication, clientId: "rp", clientSecret: "secret", clientIp: "192.0.2.10" }),
    ]);
  },
);

test("OIDC HTTP rejects confidential auth without a peer IP when proxy headers are untrusted", async () => {
  const calls: TokenInput[] = [];
  const router = createOidcHttpRouter({
    ...options,
    trustProxy: false,
    tokens: tokenRoute(async (input) => {
      calls.push(input);
      throw new Error("Unexpected exchange");
    }),
  });
  const response = await router.request("/token", {
    method: "POST",
    headers: { "X-Forwarded-For": "192.0.2.10" },
    body: new URLSearchParams({ client_id: "rp", client_secret: "secret", grant_type: "authorization_code" }),
  });
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ error: "temporarily_unavailable" });
  expect(calls).toEqual([]);
});

test.each([
  [new OidcProtocolError("invalid_grant", "Authorization grant is invalid"), "invalid_grant"],
  [new OidcStateUnavailableError("corrupt"), "state_corrupt"],
  [new OidcStateUnavailableError(), "state_unknown"],
  [new Error("Dependency unavailable"), "unavailable"],
] as const)("OIDC exchange failure reports %s as %s", (failure, failureCode) => {
  expect(new OidcExchangeFailure(failure, "consumed", { kind: "none" }).failureCode).toBe(failureCode);
});

test.each(["scope", "refresh_token"])("OIDC HTTP recognizes a duplicate %s on refresh", async (duplicate) => {
  const router = createOidcHttpRouter({
    ...options,
    tokens: tokenRoute(async (input) => {
      if (input.invalidParameters) throw new OidcProtocolError("invalid_request", "Invalid token parameters");
      throw new Error("Expected duplicate parameter");
    }),
  });
  const body = new URLSearchParams({
    client_id: "rp",
    grant_type: "refresh_token",
    refresh_token: "refresh-bearer",
    scope: "openid",
  });
  body.append(duplicate, "duplicate-value");
  const response = await router.request("/token", { method: "POST", body });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: "invalid_request" });
});

test("OIDC HTTP forwards refresh parameters and delivers the rotated token", async () => {
  const calls: TokenInput[] = [];
  const router = createOidcHttpRouter({
    ...options,
    trustProxy: false,
    tokens: tokenRoute(async (input, deliver) => {
      calls.push(input);
      input.allowOrigin?.();
      return deliver({
        access_token: "access-bearer",
        token_type: "Bearer",
        expires_in: 30,
        id_token: "id-bearer",
        scope: "openid",
        refresh_token: "rotated-bearer",
      });
    }),
  });
  const response = await router.request("/token", {
    method: "POST",
    headers: { Origin: "https://rp.example" },
    body: new URLSearchParams({
      client_id: "rp",
      grant_type: "refresh_token",
      refresh_token: "refresh-bearer",
      scope: "openid",
    }),
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("Access-Control-Allow-Origin")).toBe("https://rp.example");
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(await response.json()).toMatchObject({ refresh_token: "rotated-bearer" });
  expect(calls).toEqual([
    expect.objectContaining({
      grantType: "refresh_token",
      refreshToken: "refresh-bearer",
      scope: "openid",
      code: undefined,
      authentication: "none",
      invalidParameters: false,
    }),
  ]);
  expect(calls[0]).not.toHaveProperty("clientIp");
});

test("OIDC HTTP returns invalid_grant and reports only the refresh replay effect", async () => {
  const reports: unknown[] = [];
  const router = createOidcHttpRouter({
    ...options,
    tokens: tokenRoute(async () => {
      throw new OidcExchangeFailure(
        new OidcProtocolError("invalid_grant", "Authorization grant is invalid"),
        "consumed",
        {
          kind: "replay_family_revoked",
          status: "revoked",
        },
      );
    }),
    reportExchangeFailure: ({ effect }) => reports.push(effect),
  });
  const response = await router.request("/token", {
    method: "POST",
    body: new URLSearchParams({ client_id: "rp", grant_type: "refresh_token", refresh_token: "refresh-bearer" }),
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: "invalid_grant" });
  expect(reports).toEqual([{ kind: "replay_family_revoked", status: "revoked" }]);
});

test.each(["Basic !!!", "Basic", "Bearer invalid", ""])(
  "OIDC token challenges a malformed Authorization header %j",
  async (authorization) => {
    const router = createOidcHttpRouter({
      ...options,
      tokens: tokenRoute(async () => {
        throw new Error("Invalid Authorization should be rejected before exchanging a grant");
      }),
    });
    const response = await router.request("/token", {
      method: "POST",
      headers: { Authorization: authorization, Accept: "text/html" },
      body: new URLSearchParams({ client_id: "rp", grant_type: "authorization_code" }),
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe('Basic realm="oidc"');
    expect(await response.json()).toMatchObject({ error: "invalid_client" });
  },
);

test("OIDC token rejects mismatched Basic and form client IDs as a request error", async () => {
  const router = createOidcHttpRouter({
    ...options,
    tokens: tokenRoute(async () => {
      throw new Error("Mismatched Client IDs should be rejected before exchanging a grant");
    }),
  });
  const response = await router.request("/token", {
    method: "POST",
    headers: { Authorization: `Basic ${btoa("other:secret")}` },
    body: new URLSearchParams({ client_id: "rp", grant_type: "authorization_code" }),
  });
  expect(response.status).toBe(400);
  expect(response.headers.get("WWW-Authenticate")).toBeNull();
  expect(await response.json()).toMatchObject({ error: "invalid_request" });
});

test("OIDC UserInfo rejects a Bearer header combined with an empty form credential", async () => {
  const router = createOidcHttpRouter({
    ...options,
    userInfo: {
      forOperation() {
        throw new Error("Ambiguous credentials should be rejected before resolving the token");
      },
    },
  });
  const response = await router.request("/me", {
    method: "POST",
    headers: { Authorization: "Bearer unused" },
    body: new URLSearchParams({ access_token: "" }),
  });
  expect(response.status).toBe(400);
  expect(response.headers.get("WWW-Authenticate")).toContain('error="invalid_request"');
  expect(await response.json()).toMatchObject({ error: "invalid_request" });
});

test("OIDC UserInfo does not challenge authentication when unavailable", async () => {
  const router = createOidcHttpRouter({
    ...options,
    userInfo: {
      forOperation() {
        throw new OidcProtocolError("temporarily_unavailable", "Temporarily unavailable", 503);
      },
    },
  });
  const response = await router.request("/me", {
    headers: { Authorization: "Bearer unused", Accept: "text/html" },
  });
  expect(response.status).toBe(503);
  expect(response.headers.get("Retry-After")).toBe("3");
  expect(response.headers.get("WWW-Authenticate")).toBeNull();
  expect(await response.json()).toMatchObject({ error: "temporarily_unavailable" });
});

test.each([
  ["/auth", "GET"],
  ["/resume", "GET"],
  ["/session/end", "GET"],
  ["/session/end/confirm", "POST"],
])("OIDC %s renders an escaped local error for browser navigation", async (path, method) => {
  function fail(): never {
    throw new OidcProtocolError("invalid_request", 'Invalid value "<example>&"');
  }
  const router = createOidcHttpRouter({
    ...options,
    authorization: { ...options.authorization, forOperation: fail },
    logout: {
      discovery: () => ({
        end_session_endpoint: `${options.issuer}/session/end`,
        backchannel_logout_supported: true,
        backchannel_logout_session_supported: true,
      }),
      forOperation: fail,
    },
  });
  const body = method === "POST" ? new URLSearchParams({ xsrf: "invalid" }) : undefined;
  const response = await router.request(path, { method, body, headers: { Accept: "text/html, application/json" } });
  expect(response.status).toBe(400);
  expect(response.headers.get("Content-Type")).toStartWith("text/html");
  expect(response.headers.get("Content-Security-Policy")).toMatch(
    /^default-src 'none'; style-src 'sha256-[A-Za-z0-9+/]{43}='; base-uri 'none'; frame-ancestors 'none'$/u,
  );
  expect(response.headers.get("Vary")).toContain("Accept");
  expect(response.headers.get("Location")).toBeNull();
  const html = await response.text();
  expect(html).toContain('<html lang="zh-CN">');
  expect(html).toContain("身份认证请求失败");
  expect(html).toContain("错误码：invalid_request");
  expect(html).toContain("Invalid value &quot;&lt;example&gt;&amp;&quot;");
});

test.each(["/auth", "/session/end", "/session/end/confirm"])(
  "OIDC %s honors form ui_locales on local errors",
  async (path) => {
    const router = createOidcHttpRouter({
      ...options,
      logout: {
        discovery: () => ({
          end_session_endpoint: `${options.issuer}/session/end`,
          backchannel_logout_supported: true,
          backchannel_logout_session_supported: true,
        }),
        forOperation: options.authorization.forOperation,
      },
    });
    const response = await router.request(`${path}?ui_locales=zh`, {
      method: "POST",
      headers: { Accept: "text/html", "Accept-Language": "zh" },
      body: new URLSearchParams({ ui_locales: "fr en-US" }),
    });
    expect(response.status).toBe(503);
    const html = await response.text();
    expect(html).toContain('<html lang="en">');
    expect(html).toContain("Authentication request failed");
    expect(html).toContain("Error code: temporarily_unavailable");
  },
);

test("OIDC browser errors prefer query ui_locales over weighted Accept-Language", async () => {
  const router = createOidcHttpRouter(options);
  const headers = { Accept: "text/html", "Accept-Language": "zh;q=0.5, en;q=0.7" };
  const zh = await router.request("/auth?ui_locales=zh-CN", { headers });
  const en = await router.request("/auth", { headers });
  expect(await zh.text()).toContain('<html lang="zh-CN">');
  expect(await en.text()).toContain('<html lang="en">');
});

test.each([
  "*/*",
  "application/json",
  "text/html;q=0, */*",
  "application/json, text/html;q=0.1",
  "text/html;q=0.5, */*;q=0.8",
])("OIDC authorization returns JSON for Accept: %s", async (accept) => {
  const router = createOidcHttpRouter(options);
  const response = await router.request("/auth", { headers: { Accept: accept } });
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ error: "temporarily_unavailable" });
});

test("OIDC authorization returns HTML when Accept prefers text/html over wildcard or lower-weighted JSON", async () => {
  const router = createOidcHttpRouter(options);
  for (const accept of [
    "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "text/html, application/json;q=0.9",
  ]) {
    const response = await router.request("/auth", { headers: { Accept: accept } });
    expect(response.status).toBe(503);
    expect(response.headers.get("Content-Type")).toStartWith("text/html");
  }
});

test("OIDC browser dependency errors preserve 503 and Retry-After", async () => {
  const router = createOidcHttpRouter(options);
  const response = await router.request("/resume", { headers: { Accept: "text/html" } });
  expect(response.status).toBe(503);
  expect(response.headers.get("Content-Type")).toStartWith("text/html");
  expect(response.headers.get("Retry-After")).toBe("3");
  expect(await response.text()).not.toContain("redis://");
});

test("OIDC login guard returns JSON for browser Accept", async () => {
  const router = createOidcHttpRouter(options);
  const response = await router.request("/login-guard", { headers: { Accept: "text/html" } });
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ error: "temporarily_unavailable" });
});

const basicHeaders = { Authorization: `Basic ${btoa("rp:secret")}`, "X-Forwarded-For": "192.0.2.10" };

test.each(["/revoke", "/introspect"])("OIDC %s parses token parameters and client credentials", async (path) => {
  const calls: Parameters<TokenOperations["revoke"]>[0][] = [];
  const router = createOidcHttpRouter({
    ...options,
    tokens: tokenRoute(unexpected, {
      async revoke(input) {
        calls.push(input);
      },
      async introspect(input) {
        calls.push(input);
        return { active: false };
      },
    }),
  });
  const body = new URLSearchParams({ token: "opaque", token_type_hint: "unknown" });
  const response = await router.request(path, { method: "POST", headers: basicHeaders, body });
  expect(response.status).toBe(200);
  if (path === "/revoke") expect(await response.text()).toBe("");
  else expect(await response.json()).toEqual({ active: false });
  const expected = {
    clientId: "rp",
    clientSecret: "secret",
    clientIp: "192.0.2.10",
    token: "opaque",
    tokenTypeHint: "unknown",
  };
  expect(calls.shift()).toMatchObject({ ...expected, authentication: "client_secret_basic", invalidParameters: false });
  body.set("client_id", "rp");
  body.set("client_secret", "secret");
  for (const key of ["client_id", "token", "token_type_hint"]) {
    const duplicate = new URLSearchParams(body);
    duplicate.append(key, "extra");
    await router.request(path, { method: "POST", headers: { "X-Forwarded-For": "192.0.2.10" }, body: duplicate });
    expect(calls.shift()).toMatchObject({ ...expected, authentication: "client_secret_post", invalidParameters: true });
  }
});

test.each(["/revoke", "/introspect"])("OIDC %s rejects malformed or conflicting credentials", async (path) => {
  const router = createOidcHttpRouter({ ...options, tokens: tokenRoute() });
  for (const [headers, body] of [
    [basicHeaders, "client_secret=secret"],
    [basicHeaders, "client_id=different"],
    [{}, "client_id=rp&client_secret=first&client_secret=second"],
    [{}, "client_id=rp&client_secret=control%00"],
    [{}, "client_id=rp%00&client_secret=secret"],
    [{}, "client_secret=secret"],
  ] as const) {
    const response = await router.request(path, { method: "POST", headers, body: new URLSearchParams(body) });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_request" });
  }
  const wrongType = await router.request(path, { method: "POST", headers: basicHeaders, body: "{}" });
  expect(wrongType.status).toBe(400);
  const malformed = await router.request(path, {
    method: "POST",
    headers: { Authorization: "Basic !!!" },
    body: new URLSearchParams({ token: "opaque" }),
  });
  expect(malformed.status).toBe(401);
  expect(malformed.headers.get("WWW-Authenticate")).toBe('Basic realm="oidc"');
  expect(await malformed.json()).toMatchObject({ error: "invalid_client" });
});

test.each(["token=opaque", "client_id=spa&token=opaque", "", undefined])(
  "OIDC introspection challenges missing authentication for %j",
  async (form) => {
    const router = createOidcHttpRouter({ ...options, tokens: tokenRoute() });
    const response = await router.request("/introspect", {
      method: "POST",
      body: form === undefined ? undefined : new URLSearchParams(form),
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe('Basic realm="oidc"');
    expect(await response.json()).toMatchObject({ error: "invalid_client" });
  },
);

test.each(["/revoke", "/introspect"])("OIDC %s preserves rate limit and dependency retry delays", async (path) => {
  for (const [error, status, delay] of [
    [
      new OidcProtocolError(
        "temporarily_unavailable",
        "Rate limited",
        429,
        undefined,
        false,
        "client_auth_rate_limited",
        19,
      ),
      429,
      "19",
    ],
    [new OidcStateUnavailableError(), 503, "11"],
  ] as const) {
    const fail = async () => {
      throw error;
    };
    const router = createOidcHttpRouter({
      ...options,
      retryAfterSeconds: 11,
      tokens: tokenRoute(unexpected, { revoke: fail, introspect: fail }),
    });
    const response = await router.request(path, {
      method: "POST",
      headers: basicHeaders,
      body: new URLSearchParams({ token: "opaque" }),
    });
    expect(response.status).toBe(status);
    expect(response.headers.get("Retry-After")).toBe(delay);
    expect(response.headers.has("WWW-Authenticate")).toBe(false);
    expect(await response.json()).toMatchObject({ error: "temporarily_unavailable" });
  }
});
