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
  backchannelLogoutUri: string;
  backchannelLogoutSessionRequired: boolean;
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
  const oidc = config?.protocol === ClientSsoProtocol.Oidc ? config : undefined;
  return {
    protocol: config?.protocol,
    clientType: oidc?.clientType ?? OidcClientType.Public,
    redirectUris: oidc?.redirectUris ?? [],
    postLogoutRedirectUris: oidc?.postLogoutRedirectUris ?? [],
    backchannelLogoutUri: oidc?.backchannelLogoutUri ?? "",
    backchannelLogoutSessionRequired: oidc?.backchannelLogoutSessionRequired ?? false,
    allowedScopes: oidc?.allowedScopes ?? [OidcScope.OpenId],
    tokenEndpointAuthMethods:
      oidc?.clientType === OidcClientType.Confidential
        ? [...getClientSsoTokenEndpointAuthMethods(oidc)]
        : [...DEFAULT_CONFIDENTIAL_OIDC_AUTH_METHODS],
    pkceRequired: oidc ? isClientSsoPkceRequired(oidc) : true,
    callbackEndpoints: config?.protocol === ClientSsoProtocol.CustomSso ? config.callbackEndpoints : [],
    validRedirectUrls: config?.protocol === ClientSsoProtocol.CustomSso ? config.validRedirectUrls : [],
    subjectClaims: config?.protocol === ClientSsoProtocol.CustomSso ? config.subjectClaims : ["subjectIdentifier"],
    refreshTokenEnabled: config?.refreshToken?.enabled === true,
    refreshTokenAccessTtlSeconds: config?.refreshToken?.accessTokenTtlSeconds ?? null,
    refreshTokenTtlSeconds: config?.refreshToken?.ttlSeconds ?? null,
  };
}

export function parseClientSsoForm(values: ClientSsoFormValues) {
  const backchannelLogoutUri = values.backchannelLogoutUri?.trim();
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
          ...(backchannelLogoutUri
            ? {
                backchannelLogoutUri,
                backchannelLogoutSessionRequired: Boolean(values.backchannelLogoutSessionRequired),
              }
            : {}),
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
