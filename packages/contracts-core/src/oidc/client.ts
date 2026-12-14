export enum OidcClientType {
  Public = "public",
  Confidential = "confidential",
}

export enum OidcScope {
  OpenId = "openid",
  Profile = "profile",
  Phone = "phone",
  IamCustomAttributes = "iam:custom_attributes",
  IamEmployments = "iam:employments",
  IamAuthorization = "iam:authorization",
}

export enum OidcTokenEndpointAuthMethod {
  None = "none",
  ClientSecretBasic = "client_secret_basic",
  ClientSecretPost = "client_secret_post",
}

export const OIDC_SUPPORTED_SCOPES = [
  OidcScope.OpenId,
  OidcScope.Profile,
  OidcScope.Phone,
  OidcScope.IamCustomAttributes,
  OidcScope.IamEmployments,
  OidcScope.IamAuthorization,
] as const;

export const OIDC_FIXED_PROTOCOL_CAPABILITIES = {
  grantTypes: ["authorization_code", "refresh_token"],
  responseTypes: ["code"],
  codeChallengeMethods: ["S256"],
  subjectTypes: ["public"],
  idTokenSigningAlgorithms: ["RS256"],
  accessTokenFormat: "opaque",
} as const;
