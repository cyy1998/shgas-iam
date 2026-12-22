import { expect, test } from "bun:test";
import type { ClientSsoConfig } from "@iam/contracts-core";
import {
  ClientSsoConfigSchema,
  ClientSsoProtocol,
  ClientStatus,
  OidcClientType,
  OidcScope,
  OidcTokenEndpointAuthMethod,
} from "@iam/contracts-core";
import { toGenericClientRuntimeDto } from "../schema";
import { normalizeClientSsoConfig } from "../sso-configuration";
import { toClientSsoRuntimeDto } from "../sso-schema";

const oidc = {
  protocol: ClientSsoProtocol.Oidc,
  clientType: OidcClientType.Public,
  redirectUris: ["https://rp.example/cb"],
  postLogoutRedirectUris: [],
  allowedScopes: [OidcScope.OpenId],
} satisfies ClientSsoConfig;
const custom = {
  protocol: ClientSsoProtocol.CustomSso,
  callbackEndpoints: ["https://rp.example/cb"],
  validRedirectUrls: ["https://rp.example/*"],
  subjectClaims: ["subjectIdentifier"],
} satisfies ClientSsoConfig;

test("strict single protocol configuration rejects mixed/retired fields", () => {
  expect(ClientSsoConfigSchema.parse(oidc)).toEqual(oidc);
  expect(ClientSsoConfigSchema.parse(custom)).toEqual(custom);
  for (const value of [
    { ...oidc, tokenEndpointAuthMethod: "client_secret_post" },
    { ...oidc, callbackEndpoints: custom.callbackEndpoints },
    { ...oidc, allowedScopes: [OidcScope.Profile] },
    { ...oidc, redirectUris: ["https://rp.example/*"] },
    { ...custom, mode: "gateway" },
    { ...custom, logoutEndpoint: "https://rp.example/logout" },
    { ...custom, callbackEndpoints: "https://rp.example/cb" },
    { ...custom, subjectClaims: [] },
    { ...custom, subjectClaims: ["profile:name"] },
    { ...custom, subjectClaims: ["subjectIdentifier", "subjectIdentifier"] },
    { ...custom, orcas: { enabled: true, url: "https://untrusted.example" } },
  ])
    expect(ClientSsoConfigSchema.safeParse(value).success).toBe(false);
  expect(() => normalizeClientSsoConfig({ ...custom, validRedirectUrls: ["*"] } as never)).toThrow();
  expect(normalizeClientSsoConfig(custom)).toEqual(custom);
});

test("OIDC normalization omits defaults and preserves single-method restrictions in the list field", () => {
  const { None, ClientSecretBasic, ClientSecretPost } = OidcTokenEndpointAuthMethod;
  expect(normalizeClientSsoConfig({ ...oidc, tokenEndpointAuthMethod: None })).toEqual(oidc);
  expect(normalizeClientSsoConfig({ ...oidc, tokenEndpointAuthMethods: [None] })).toEqual(oidc);

  const confidential = { ...oidc, clientType: OidcClientType.Confidential };
  expect(normalizeClientSsoConfig(confidential)).toEqual(confidential);
  expect(
    normalizeClientSsoConfig({
      ...confidential,
      tokenEndpointAuthMethods: [ClientSecretPost, ClientSecretBasic],
    }),
  ).toEqual(confidential);
  for (const method of [ClientSecretBasic, ClientSecretPost]) {
    const restricted = { ...confidential, tokenEndpointAuthMethods: [method] };
    expect(normalizeClientSsoConfig({ ...confidential, tokenEndpointAuthMethod: method })).toEqual(restricted);
    expect(normalizeClientSsoConfig(restricted)).toEqual(restricted);
  }
});

test("configuration normalization canonicalizes callback endpoints and sorts endpoints, redirects and claims", () => {
  expect(
    normalizeClientSsoConfig({
      ...custom,
      callbackEndpoints: ["https://RP.example:443/z", "https://rp.example/path/../a"],
      validRedirectUrls: ["https://rp.example/z/*", "https://rp.example/a"],
      subjectClaims: ["subjectIdentifier", "profile:name"],
    }),
  ).toEqual({
    ...custom,
    callbackEndpoints: ["https://rp.example/a", "https://rp.example/z"],
    validRedirectUrls: ["https://rp.example/a", "https://rp.example/z/*"],
    subjectClaims: ["profile:name", "subjectIdentifier"],
  });
});

test.each([oidc, custom])("normalizes Refresh Token configuration for $protocol", (config) => {
  expect(normalizeClientSsoConfig(config)).not.toHaveProperty("refreshToken");
  expect(normalizeClientSsoConfig({ ...config, refreshToken: { enabled: false, ttlSeconds: 60 } })).not.toHaveProperty(
    "refreshToken",
  );
  expect(normalizeClientSsoConfig({ ...config, refreshToken: { enabled: true, ttlSeconds: undefined } })).toStrictEqual(
    {
      ...config,
      refreshToken: { enabled: true },
    },
  );
  const refreshToken = { enabled: true, accessTokenTtlSeconds: 60, ttlSeconds: 120 };
  expect(normalizeClientSsoConfig({ ...config, refreshToken })).toStrictEqual({ ...config, refreshToken });
});

test("Client runtime mappers remove current plaintext and credential identity", () => {
  const row = {
    id: 1,
    clientCode: "portal",
    clientName: "Portal",
    clientSecret: "internal-only",
    url: null,
    status: ClientStatus.Enable,
    description: null,
    isDelete: false,
    createTime: new Date(),
    updateTime: new Date(),
    extAttributes: { ssoSecret: "nested-secret" },
    ssoConfig: oidc,
    ssoEnabled: true,
    hasSsoSecret: true,
    ssoSecret: "CURRENT-SECRET-SENTINEL",
    ssoCredentialId: "eb1aab79-3f8a-4313-a993-bb6c6808ddc9",
    ssoSecretUpdatedAt: new Date().toISOString(),
    futureSensitiveColumn: "FUTURE-SECRET-SENTINEL",
  };
  for (const mapper of [toGenericClientRuntimeDto, toClientSsoRuntimeDto]) {
    const result = mapper(row);
    expect(Object.keys(result)).not.toContain("ssoSecret");
    expect(Object.keys(result)).not.toContain("ssoCredentialId");
    expect(Object.keys(result)).not.toContain("ssoSecretUpdatedAt");
    expect(Object.keys(result)).not.toContain("futureSensitiveColumn");
    expect(JSON.stringify(result)).not.toContain("SECRET-SENTINEL");
  }
  expect(toClientSsoRuntimeDto(row)).toEqual({
    id: 1,
    clientCode: "portal",
    clientName: "Portal",
    status: ClientStatus.Enable,
    isDelete: false,
    ssoConfig: oidc,
    ssoEnabled: true,
  });
});

test("back-channel logout defaults the session requirement only when a URI is configured", () => {
  expect(normalizeClientSsoConfig({ ...oidc, backchannelLogoutUri: undefined })).toStrictEqual(oidc);
  const configured = { ...oidc, backchannelLogoutUri: "https://rp.example/logout" };
  expect(normalizeClientSsoConfig(configured)).toStrictEqual({
    ...configured,
    backchannelLogoutSessionRequired: false,
  });
  const required = { ...configured, backchannelLogoutSessionRequired: true };
  expect(normalizeClientSsoConfig(required)).toStrictEqual(required);
});
