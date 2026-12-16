import {
  type ClientSsoConfig,
  ClientSsoProtocol,
  OidcClientType,
  OidcScope,
  OidcTokenEndpointAuthMethod,
} from "@iam/contracts-core";
import { expect, it } from "vitest";
import { parseClientSsoForm, readClientSsoForm } from "../client-sso-form";

const confidential = {
  protocol: ClientSsoProtocol.Oidc,
  clientType: OidcClientType.Confidential,
  redirectUris: ["https://app.example/callback"],
  postLogoutRedirectUris: [],
  allowedScopes: [OidcScope.OpenId],
} satisfies ClientSsoConfig;

it("preserves an explicit legacy Post setting", () => {
  expect(
    readClientSsoForm({ ...confidential, tokenEndpointAuthMethod: OidcTokenEndpointAuthMethod.ClientSecretPost }),
  ).toMatchObject({ tokenEndpointAuthMethods: ["client_secret_post"], pkceRequired: true });
});

it.each([
  null,
  confidential,
  {
    protocol: ClientSsoProtocol.CustomSso,
    callbackEndpoints: ["https://app.example/callback"],
    validRedirectUrls: ["https://app.example/*"],
    subjectClaims: ["subjectIdentifier"],
  } satisfies ClientSsoConfig,
])("defaults to Basic, Post and PKCE when no method is stored (%j)", (config) => {
  expect(readClientSsoForm(config)).toMatchObject({
    tokenEndpointAuthMethods: ["client_secret_basic", "client_secret_post"],
    pkceRequired: true,
  });
});

it("maps public OIDC fields without leaking confidential or custom settings", () => {
  const uri = "https://app.example/callback";
  const result = parseClientSsoForm({
    protocol: ClientSsoProtocol.Oidc,
    clientType: OidcClientType.Public,
    redirectUris: [uri],
    postLogoutRedirectUris: [],
    allowedScopes: [OidcScope.OpenId],
    tokenEndpointAuthMethods: [OidcTokenEndpointAuthMethod.ClientSecretBasic],
    pkceRequired: false,
    callbackEndpoints: [uri],
    validRedirectUrls: ["https://app.example/*"],
    subjectClaims: ["subjectIdentifier"],
    refreshTokenEnabled: true,
    refreshTokenAccessTtlSeconds: null,
    refreshTokenTtlSeconds: 600,
  });
  expect(result).toEqual({
    success: true,
    data: {
      protocol: "oidc",
      clientType: OidcClientType.Public,
      redirectUris: [uri],
      postLogoutRedirectUris: [],
      allowedScopes: ["openid"],
      refreshToken: { enabled: true, ttlSeconds: 600 },
    },
  });
  if (!result.success) throw result.error;
  expect(readClientSsoForm(result.data)).toMatchObject({
    tokenEndpointAuthMethods: ["client_secret_basic", "client_secret_post"],
    pkceRequired: true,
    refreshTokenEnabled: true,
    refreshTokenTtlSeconds: 600,
    callbackEndpoints: [],
  });
});
