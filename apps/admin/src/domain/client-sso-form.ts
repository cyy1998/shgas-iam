import {
  type ClientSsoConfig,
  ClientSsoConfigSchema,
  ClientSsoProtocol,
  DEFAULT_CONFIDENTIAL_OIDC_AUTH_METHODS,
  getClientSsoTokenEndpointAuthMethods,
  isClientSsoPkceRequired,
  OidcClientType,
  OidcScope,
  type OidcTokenEndpointAuthMethod,
} from "@iam/contracts-core";

export type ClientSsoFormValues = {
  protocol: ClientSsoProtocol;
  clientType: OidcClientType;
  redirectUris: string[];
  postLogoutRedirectUris: string[];
  allowedScopes: OidcScope[];
  tokenEndpointAuthMethods: OidcTokenEndpointAuthMethod[];
  pkceRequired: boolean;
  callbackEndpoints: string[];
  validRedirectUrls: string[];
  subjectClaims: string[];
  refreshTokenEnabled: boolean;
  refreshTokenAccessTtlSeconds: number | null;
  refreshTokenTtlSeconds: number | null;
};

export function readClientSsoForm(config: ClientSsoConfig | null): Partial<ClientSsoFormValues> {
  return {
    protocol: config?.protocol,
    clientType: config?.protocol === ClientSsoProtocol.Oidc ? config.clientType : OidcClientType.Public,
    redirectUris: config?.protocol === ClientSsoProtocol.Oidc ? config.redirectUris : [],
    postLogoutRedirectUris: config?.protocol === ClientSsoProtocol.Oidc ? config.postLogoutRedirectUris : [],
    allowedScopes: config?.protocol === ClientSsoProtocol.Oidc ? config.allowedScopes : [OidcScope.OpenId],
    tokenEndpointAuthMethods:
      config?.protocol === ClientSsoProtocol.Oidc && config.clientType === OidcClientType.Confidential
        ? [...getClientSsoTokenEndpointAuthMethods(config)]
        : [...DEFAULT_CONFIDENTIAL_OIDC_AUTH_METHODS],
    pkceRequired: config?.protocol === ClientSsoProtocol.Oidc ? isClientSsoPkceRequired(config) : true,
    callbackEndpoints: config?.protocol === ClientSsoProtocol.CustomSso ? config.callbackEndpoints : [],
    validRedirectUrls: config?.protocol === ClientSsoProtocol.CustomSso ? config.validRedirectUrls : [],
    subjectClaims: config?.protocol === ClientSsoProtocol.CustomSso ? config.subjectClaims : ["subjectIdentifier"],
    refreshTokenEnabled: config?.refreshToken?.enabled === true,
    refreshTokenAccessTtlSeconds: config?.refreshToken?.accessTokenTtlSeconds ?? null,
    refreshTokenTtlSeconds: config?.refreshToken?.ttlSeconds ?? null,
  };
}

export function parseClientSsoForm(values: ClientSsoFormValues) {
  const refreshTokenConfig = values.refreshTokenEnabled
    ? {
        refreshToken: {
          enabled: true as const,
          ...(values.refreshTokenAccessTtlSeconds == null
            ? {}
            : { accessTokenTtlSeconds: values.refreshTokenAccessTtlSeconds }),
          ...(values.refreshTokenTtlSeconds == null ? {} : { ttlSeconds: values.refreshTokenTtlSeconds }),
        },
      }
    : {};
  return ClientSsoConfigSchema.safeParse(
    values.protocol === ClientSsoProtocol.Oidc
      ? {
          protocol: values.protocol,
          clientType: values.clientType,
          redirectUris: values.redirectUris,
          postLogoutRedirectUris: values.postLogoutRedirectUris,
          allowedScopes: values.allowedScopes,
          ...(values.clientType === OidcClientType.Confidential
            ? { tokenEndpointAuthMethods: values.tokenEndpointAuthMethods, pkceRequired: values.pkceRequired }
            : {}),
          ...refreshTokenConfig,
        }
      : {
          protocol: values.protocol,
          callbackEndpoints: values.callbackEndpoints,
          validRedirectUrls: values.validRedirectUrls,
          subjectClaims: values.subjectClaims,
          ...refreshTokenConfig,
        },
    {
      error: (issue) =>
        issue.code === "too_small" && issue.path?.[0] === "tokenEndpointAuthMethods"
          ? "请至少选择一种令牌端点认证方式"
          : undefined,
    },
  );
}
