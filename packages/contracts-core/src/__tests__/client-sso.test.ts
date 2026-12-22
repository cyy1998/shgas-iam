import { describe, expect, it } from "bun:test";
import {
  type ClientSsoConfig,
  ClientSsoConfigSchema,
  ClientSsoOidcConfigSchema,
  ClientSsoProtocol,
  ClientSsoRefreshTokenConfigSchema,
  getClientSsoTokenEndpointAuthMethods,
  isClientSsoPkceRequired,
  isClientSsoRefreshTokenEnabled,
  isClientSsoTokenEndpointAuthMethodAllowed,
  matchesRegisteredOidcOrigin,
  matchesRegisteredOidcRedirectUri,
} from "../client-sso";
import {
  OIDC_FIXED_PROTOCOL_CAPABILITIES,
  OIDC_SUPPORTED_SCOPES,
  OidcClientType,
  OidcScope,
  OidcTokenEndpointAuthMethod,
} from "../oidc/client";

const endpoint = "https://app.example.com/sso/callback";
const config = {
  protocol: ClientSsoProtocol.CustomSso,
  callbackEndpoints: [endpoint, "http://localhost:8000/callback?tenant=local"],
  validRedirectUrls: ["https://app.example.com/home"],
  subjectClaims: ["subjectIdentifier"],
} satisfies ClientSsoConfig;

describe("Custom SSO callback endpoints", () => {
  it("accepts a list of exact endpoints", () => {
    expect(ClientSsoConfigSchema.parse(config)).toEqual(config);
  });

  it.each(
    [
      undefined,
      null,
      [],
      [""],
      ["ftp://app.example.com/cb"],
      ["https://*.example.com/cb"],
      ["https://%2a.example.com/cb"],
      ["https://app.example.com/*"],
      [`${endpoint}#fragment`],
      [`${endpoint}#`],
      [endpoint, endpoint],
      [endpoint, "https://app.example.com:443/sso/callback"],
      ["https://APP.example.com/sso/callback", endpoint],
    ].map((value) => ({ value })),
  )("rejects invalid callback endpoints $value", ({ value }) => {
    expect(ClientSsoConfigSchema.safeParse({ ...config, callbackEndpoints: value }).success).toBe(false);
  });

  it.each([
    { callbackType: "managed" },
    { callbackType: "business" },
    { callbackEndpoint: endpoint },
    { orcas: { enabled: true } },
    { orcas: { enabled: false } },
  ])("rejects retired configuration %j", (legacy) => {
    expect(ClientSsoConfigSchema.safeParse({ ...config, ...legacy }).success).toBe(false);
  });
});

const publicOidc = {
  protocol: ClientSsoProtocol.Oidc,
  clientType: OidcClientType.Public,
  redirectUris: ["https://rp.example/callback"],
  postLogoutRedirectUris: [],
  allowedScopes: [OidcScope.OpenId],
} satisfies ClientSsoConfig;
const confidentialOidc = { ...publicOidc, clientType: OidcClientType.Confidential };
const nativeRedirect = "com.example.app:/callback";

describe("OIDC Back-Channel Logout", () => {
  const backchannelLogoutUri = "https://rp.example/logout?tenant=one";
  it.each([
    { backchannelLogoutUri },
    { backchannelLogoutUri, backchannelLogoutSessionRequired: true },
    { backchannelLogoutUri: "http://localhost:8000/logout", backchannelLogoutSessionRequired: false },
  ])("accepts %j", (logout) => {
    const input = { ...confidentialOidc, ...logout };
    expect(ClientSsoConfigSchema.parse(input)).toStrictEqual(input);
  });

  it.each([
    { backchannelLogoutSessionRequired: false },
    { backchannelLogoutSessionRequired: true },
    { backchannelLogoutUri, backchannelLogoutSessionRequired: "false" },
    { backchannelLogoutUri: nativeRedirect },
    { backchannelLogoutUri: "https:rp.example/logout" },
    { backchannelLogoutUri: "HTTP://rp.example/logout" },
    { backchannelLogoutUri: "https://user:pass@rp.example/logout" },
    { backchannelLogoutUri: "https://*.example/logout" },
    { backchannelLogoutUri: "https://rp.example/logout#fragment" },
    { backchannelLogoutUri: "" },
  ])("rejects %j even for public clients", (logout) => {
    expect(ClientSsoConfigSchema.safeParse({ ...publicOidc, ...logout }).success).toBe(false);
  });
});

describe("online Refresh Token configuration", () => {
  it.each([publicOidc, config])("is opt-in for $protocol", (base) => {
    expect(isClientSsoRefreshTokenEnabled(ClientSsoConfigSchema.parse(base))).toBe(false);
    expect(
      isClientSsoRefreshTokenEnabled(ClientSsoConfigSchema.parse({ ...base, refreshToken: { enabled: false } })),
    ).toBe(false);
    const refreshToken = { enabled: true, accessTokenTtlSeconds: 1, ttlSeconds: 315_360_000 };
    const enabled = ClientSsoConfigSchema.parse({ ...base, refreshToken });
    expect(enabled.refreshToken).toEqual(refreshToken);
    expect(isClientSsoRefreshTokenEnabled(enabled)).toBe(true);
  });

  it("advertises the online grant without adding an offline scope", () => {
    expect(OIDC_FIXED_PROTOCOL_CAPABILITIES.grantTypes).toEqual(["authorization_code", "refresh_token"]);
    expect([...OIDC_SUPPORTED_SCOPES]).not.toContain("offline_access");
    expect(
      ClientSsoOidcConfigSchema.safeParse({ ...publicOidc, allowedScopes: [OidcScope.OpenId, "offline_access"] })
        .success,
    ).toBe(false);
  });

  it("requires the access deadline to fit the refresh deadline", () => {
    const result = ClientSsoRefreshTokenConfigSchema.safeParse({
      enabled: true,
      accessTokenTtlSeconds: 61,
      ttlSeconds: 60,
    });
    expect(result.error?.issues).toMatchObject([
      { path: ["accessTokenTtlSeconds"], message: "Access Token 有效期不得大于 Refresh Token 有效期" },
    ]);
    expect(
      ClientSsoRefreshTokenConfigSchema.safeParse({ enabled: true, accessTokenTtlSeconds: 60, ttlSeconds: 60 }).success,
    ).toBe(true);
  });

  it.each([
    { enabled: true, ttlSeconds: 0 },
    { enabled: true, ttlSeconds: 315_360_001 },
    { enabled: true, accessTokenTtlSeconds: 1.5 },
    { enabled: true, offline: true },
    { ttlSeconds: 60 },
  ])("rejects invalid refresh configuration %j", (refreshToken) => {
    expect(ClientSsoRefreshTokenConfigSchema.safeParse(refreshToken).success).toBe(false);
  });
});

describe("OIDC client settings", () => {
  const { None: none, ClientSecretBasic: basic, ClientSecretPost: post } = OidcTokenEndpointAuthMethod;

  it.each([
    { config: publicOidc, expected: [none] },
    { config: { ...publicOidc, tokenEndpointAuthMethod: none }, expected: [none] },
    { config: { ...publicOidc, tokenEndpointAuthMethods: [none] }, expected: [none] },
    { config: confidentialOidc, expected: [basic, post] },
    { config: { ...confidentialOidc, tokenEndpointAuthMethod: basic }, expected: [basic] },
    { config: { ...confidentialOidc, tokenEndpointAuthMethod: post }, expected: [post] },
    { config: { ...confidentialOidc, tokenEndpointAuthMethods: [basic] }, expected: [basic] },
    { config: { ...confidentialOidc, tokenEndpointAuthMethods: [post] }, expected: [post] },
    { config: { ...confidentialOidc, tokenEndpointAuthMethods: [basic, post] }, expected: [basic, post] },
    { config: { ...confidentialOidc, tokenEndpointAuthMethods: [post, basic] }, expected: [basic, post] },
  ])("resolves allowed authentication methods in canonical order for %j", ({ config, expected }) => {
    const parsed = ClientSsoOidcConfigSchema.parse(config);
    expect(getClientSsoTokenEndpointAuthMethods(parsed)).toEqual(expected);
    for (const method of [none, basic, post]) {
      expect(isClientSsoTokenEndpointAuthMethodAllowed(parsed, method)).toBe(
        expected.some((value) => value === method),
      );
    }
  });

  it("deduplicates methods when resolving an unparsed registration", () => {
    expect(
      getClientSsoTokenEndpointAuthMethods({ ...confidentialOidc, tokenEndpointAuthMethods: [post, basic, post] }),
    ).toEqual([basic, post]);
  });

  it("keeps the effective settings of existing registrations", () => {
    expect(getClientSsoTokenEndpointAuthMethods(publicOidc)).toEqual([OidcTokenEndpointAuthMethod.None]);
    expect(isClientSsoPkceRequired(publicOidc)).toBe(true);
    expect(getClientSsoTokenEndpointAuthMethods(confidentialOidc)).toEqual([
      OidcTokenEndpointAuthMethod.ClientSecretBasic,
      OidcTokenEndpointAuthMethod.ClientSecretPost,
    ]);
    expect(isClientSsoPkceRequired(confidentialOidc)).toBe(true);
  });

  it("allows Confidential overrides and Public explicit defaults", () => {
    const confidential = ClientSsoOidcConfigSchema.parse({
      ...confidentialOidc,
      tokenEndpointAuthMethod: OidcTokenEndpointAuthMethod.ClientSecretPost,
      pkceRequired: false,
    });
    expect(getClientSsoTokenEndpointAuthMethods(confidential)).toEqual([OidcTokenEndpointAuthMethod.ClientSecretPost]);
    expect(isClientSsoPkceRequired(confidential)).toBe(false);
    expect(
      ClientSsoOidcConfigSchema.safeParse({
        ...publicOidc,
        tokenEndpointAuthMethod: OidcTokenEndpointAuthMethod.None,
        pkceRequired: true,
      }).success,
    ).toBe(true);
  });

  it.each([
    { ...publicOidc, tokenEndpointAuthMethod: none, tokenEndpointAuthMethods: [none] },
    { ...confidentialOidc, tokenEndpointAuthMethod: basic, tokenEndpointAuthMethods: [post] },
    { ...publicOidc, tokenEndpointAuthMethods: [] },
    { ...publicOidc, tokenEndpointAuthMethods: [none, none] },
    { ...publicOidc, tokenEndpointAuthMethods: [basic] },
    { ...publicOidc, tokenEndpointAuthMethods: [post] },
    { ...publicOidc, tokenEndpointAuthMethods: [none, post] },
    { ...confidentialOidc, tokenEndpointAuthMethods: [] },
    { ...confidentialOidc, tokenEndpointAuthMethods: [basic, basic] },
    { ...confidentialOidc, tokenEndpointAuthMethods: [post, post] },
    { ...confidentialOidc, tokenEndpointAuthMethods: [none] },
    { ...confidentialOidc, tokenEndpointAuthMethods: [basic, none] },
    { ...confidentialOidc, tokenEndpointAuthMethods: ["private_key_jwt"] },
    { ...confidentialOidc, tokenEndpointAuthMethods: basic },
    { ...confidentialOidc, tokenEndpointAuthMethods: null },
    { ...publicOidc, tokenEndpointAuthMethod: OidcTokenEndpointAuthMethod.ClientSecretBasic },
    { ...publicOidc, tokenEndpointAuthMethod: OidcTokenEndpointAuthMethod.ClientSecretPost },
    { ...publicOidc, pkceRequired: false },
    { ...confidentialOidc, tokenEndpointAuthMethod: OidcTokenEndpointAuthMethod.None },
    { ...confidentialOidc, pkceRequired: "false" },
    { ...confidentialOidc, redirectUris: [nativeRedirect] },
    { ...confidentialOidc, postLogoutRedirectUris: [nativeRedirect] },
  ])("rejects invalid settings %j", (config) => {
    expect(ClientSsoOidcConfigSchema.safeParse(config).success).toBe(false);
  });

  it("accepts an exact private-use URI for Public login and logout", () => {
    const config = ClientSsoOidcConfigSchema.parse({
      ...publicOidc,
      redirectUris: [nativeRedirect],
      postLogoutRedirectUris: ["com.example.app:/signed-out"],
    });
    expect(matchesRegisteredOidcRedirectUri(config, nativeRedirect)).toBe(true);
    expect(matchesRegisteredOidcRedirectUri(config, "com.example.app:/CALLBACK")).toBe(false);
    expect(matchesRegisteredOidcOrigin(config.redirectUris, "null")).toBe(false);
    expect(matchesRegisteredOidcOrigin(publicOidc.redirectUris, "https://rp.example")).toBe(true);
    expect(matchesRegisteredOidcOrigin(["blob:https://rp.example/example"], "https://rp.example")).toBe(false);
  });

  it.each([
    "custom:/callback",
    "javascript:alert(1)",
    "data:text/plain,callback",
    "file:/callback",
    "vbscript:callback",
    "blob:https://rp.example/callback",
    "com.example.app:/callback#",
    "com.example.app:/callback/*",
    "com.example.app:/{callback}",
    "com.example.app:/call back",
    "com.example.app:/callback\x00",
    "com.example.app://user:pass@rp.example/callback",
    "com.example.app://@rp.example/callback",
  ])("rejects unsafe Public redirect URI %j", (uri) => {
    expect(ClientSsoOidcConfigSchema.safeParse({ ...publicOidc, redirectUris: [uri] }).success).toBe(false);
    expect(ClientSsoOidcConfigSchema.safeParse({ ...publicOidc, postLogoutRedirectUris: [uri] }).success).toBe(false);
  });

  it.each(["127.0.0.1", "[::1]"])("matches explicit ports only for a portless Public loopback at %s", (host) => {
    const registered = `http://${host}/callback?a=1&b=2`;
    const dynamic = `http://${host}:49213/callback?a=1&b=2`;
    const config = { ...publicOidc, redirectUris: [registered] };
    for (const valid of [registered, dynamic, dynamic.replace(":49213", ":80"), dynamic.replace(":49213", ":65535")]) {
      expect(matchesRegisteredOidcRedirectUri(config, valid)).toBe(true);
    }
    for (const invalid of [
      dynamic.replace(":49213", ":0"),
      dynamic.replace(":49213", ":65536"),
      dynamic.replace("http:", "https:"),
      dynamic.replace(host, "localhost"),
      dynamic.replace(host, `user@${host}`),
      dynamic.replace("/callback", "/other/../callback"),
      dynamic.replace("a=1&b=2", "b=2&a=1"),
      `${dynamic}#`,
      `${dynamic}\t`,
    ]) {
      expect(matchesRegisteredOidcRedirectUri(config, invalid)).toBe(false);
    }
    expect(matchesRegisteredOidcRedirectUri({ ...confidentialOidc, redirectUris: [registered] }, dynamic)).toBe(false);
    expect(
      matchesRegisteredOidcRedirectUri({ ...config, redirectUris: [dynamic.replace(":49213", ":80")] }, dynamic),
    ).toBe(false);
  });
});
