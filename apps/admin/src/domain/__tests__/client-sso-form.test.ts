import { ClientSsoProtocol, OidcClientType, OidcScope, OidcTokenEndpointAuthMethod } from "@iam/contracts-core";
import { expect, it } from "vitest";
import { parseClientSsoForm, readClientSsoForm } from "../client-sso-form";

it("maps public OIDC fields without leaking confidential or custom settings", () => {
  const uri = "https://app.example/callback";
  const result = parseClientSsoForm({
    protocol: ClientSsoProtocol.Oidc,
    clientType: OidcClientType.Public,
    redirectUris: [uri],
    postLogoutRedirectUris: [],
    allowedScopes: [OidcScope.OpenId],
    tokenEndpointAuthMethod: OidcTokenEndpointAuthMethod.ClientSecretBasic,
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
    pkceRequired: true,
    refreshTokenEnabled: true,
    refreshTokenTtlSeconds: 600,
    callbackEndpoints: [],
  });
});
