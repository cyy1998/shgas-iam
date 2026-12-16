import {
  type ClientSsoConfig,
  ClientSsoProtocol,
  OidcClientType,
  OidcScope,
  OidcTokenEndpointAuthMethod,
} from "@iam/contracts-core";
import { expect, it } from "vitest";
import { type ClientSsoFormValues, parseClientSsoForm, readClientSsoForm } from "../client-sso-form";

const confidential = {
  protocol: ClientSsoProtocol.Oidc,
  clientType: OidcClientType.Confidential,
  redirectUris: ["https://app.example/callback"],
  postLogoutRedirectUris: [],
  allowedScopes: [OidcScope.OpenId],
} satisfies ClientSsoConfig;

const uri = "https://app.example/callback";
const publicForm: ClientSsoFormValues = {
  protocol: ClientSsoProtocol.Oidc,
  clientType: OidcClientType.Public,
  redirectUris: [uri],
  postLogoutRedirectUris: [],
  backchannelLogoutUri: "",
  backchannelLogoutSessionRequired: false,
  allowedScopes: [OidcScope.OpenId],
  tokenEndpointAuthMethods: [OidcTokenEndpointAuthMethod.ClientSecretBasic],
  pkceRequired: false,
  callbackEndpoints: [uri],
  validRedirectUrls: ["https://app.example/*"],
  subjectClaims: ["subjectIdentifier"],
  refreshTokenEnabled: true,
  refreshTokenAccessTtlSeconds: null,
  refreshTokenTtlSeconds: 600,
};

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
    backchannelLogoutUri: "",
    backchannelLogoutSessionRequired: false,
  });
});

it.each([true, false])("trims the back-channel URL and preserves the sid requirement (%s)", (required) => {
  const backchannelLogoutUri = "http://localhost:8080/logout?tenant=one";
  const result = parseClientSsoForm({
    ...publicForm,
    backchannelLogoutUri: `  ${backchannelLogoutUri}  `,
    backchannelLogoutSessionRequired: required,
  });
  if (!result.success) throw result.error;
  const expected = { backchannelLogoutUri, backchannelLogoutSessionRequired: required };
  expect(result.data).toMatchObject(expected);
  expect(readClientSsoForm(result.data)).toMatchObject(expected);
});

it.each(["com.example.app:/logout", "https:app.example/logout", "https://*.example/logout"])(
  "rejects invalid back-channel URL %s even on a public client",
  (backchannelLogoutUri) => {
    const result = parseClientSsoForm({ ...publicForm, backchannelLogoutUri });
    expect(result).toMatchObject({ success: false, error: { issues: [{ path: ["backchannelLogoutUri"] }] } });
  },
);

it("maps public OIDC fields without leaking confidential or custom settings", () => {
  const result = parseClientSsoForm({
    ...publicForm,
    backchannelLogoutUri: "   ",
    backchannelLogoutSessionRequired: true,
  });
  expect(result).toStrictEqual({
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
