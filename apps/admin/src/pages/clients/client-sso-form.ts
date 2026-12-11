import type { ClientSsoDetail } from "@admin/services/client-sso";
import {
  ClientSsoConfigSchema,
  ClientSsoProtocol,
  getClientSsoTokenEndpointAuthMethod,
  isClientSsoPkceRequired,
  OidcClientType,
  OidcScope,
  OidcTokenEndpointAuthMethod,
} from "@iam/contracts-core";

export type ClientSsoFormValues = {
  protocol: ClientSsoProtocol;
  clientType: OidcClientType;
  redirectUris: string[];
  postLogoutRedirectUris: string[];
  allowedScopes: OidcScope[];
  tokenEndpointAuthMethod: OidcTokenEndpointAuthMethod;
  pkceRequired: boolean;
  callbackEndpoints: string[];
  validRedirectUrls: string[];
  subjectClaims: string[];
  refreshTokenEnabled: boolean;
  refreshTokenAccessTtlSeconds: number | null;
  refreshTokenTtlSeconds: number | null;
};

export function readClientSsoForm(config: ClientSsoDetail["ssoConfig"]): Partial<ClientSsoFormValues> {
  return {
    protocol: config?.protocol,
    clientType: config?.protocol === ClientSsoProtocol.Oidc ? config.clientType : OidcClientType.Public,
    redirectUris: config?.protocol === ClientSsoProtocol.Oidc ? config.redirectUris : [],
    postLogoutRedirectUris: config?.protocol === ClientSsoProtocol.Oidc ? config.postLogoutRedirectUris : [],
    allowedScopes: config?.protocol === ClientSsoProtocol.Oidc ? config.allowedScopes : [OidcScope.OpenId],
    tokenEndpointAuthMethod:
      config?.protocol === ClientSsoProtocol.Oidc && config.clientType === OidcClientType.Confidential
        ? getClientSsoTokenEndpointAuthMethod(config)
        : OidcTokenEndpointAuthMethod.ClientSecretBasic,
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
            ? { tokenEndpointAuthMethod: values.tokenEndpointAuthMethod, pkceRequired: values.pkceRequired }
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
  );
}
