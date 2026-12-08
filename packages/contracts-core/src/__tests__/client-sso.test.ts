import { describe, expect, it } from "bun:test";
import {
  type ClientSsoConfig,
  ClientSsoConfigSchema,
  ClientSsoOidcConfigSchema,
  ClientSsoProtocol,
  getClientSsoTokenEndpointAuthMethod,
  isClientSsoPkceRequired,
  matchesRegisteredOidcOrigin,
  matchesRegisteredOidcRedirectUri,
} from "../client-sso";
import { OidcClientType, OidcScope, OidcTokenEndpointAuthMethod } from "../oidc/client";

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

describe("OIDC client settings", () => {
  it("keeps the effective settings of existing registrations", () => {
    expect(getClientSsoTokenEndpointAuthMethod(publicOidc)).toBe(OidcTokenEndpointAuthMethod.None);
    expect(isClientSsoPkceRequired(publicOidc)).toBe(true);
    expect(getClientSsoTokenEndpointAuthMethod(confidentialOidc)).toBe(OidcTokenEndpointAuthMethod.ClientSecretBasic);
    expect(isClientSsoPkceRequired(confidentialOidc)).toBe(true);
  });

  it("allows Confidential overrides and Public explicit defaults", () => {
    const confidential = ClientSsoOidcConfigSchema.parse({
      ...confidentialOidc,
      tokenEndpointAuthMethod: OidcTokenEndpointAuthMethod.ClientSecretPost,
      pkceRequired: false,
    });
    expect(getClientSsoTokenEndpointAuthMethod(confidential)).toBe(OidcTokenEndpointAuthMethod.ClientSecretPost);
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
