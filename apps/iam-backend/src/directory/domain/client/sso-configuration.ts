import type { ClientSsoConfig } from "@iam/contracts-core";
import {
  ClientSsoConfigSchema,
  ClientSsoProtocol,
  getClientSsoTokenEndpointAuthMethods,
  isClientSsoPkceRequired,
  OidcClientType,
} from "@iam/contracts-core";
import { validateRedirectUrlPattern } from "./redirect-url-pattern";

export const ValidatedClientSsoConfigSchema = ClientSsoConfigSchema.superRefine((config, ctx) => {
  if (config.protocol === ClientSsoProtocol.CustomSso) {
    config.validRedirectUrls.forEach((pattern, index) => {
      if (!validateRedirectUrlPattern(pattern).ok) {
        ctx.addIssue({ code: "custom", path: ["validRedirectUrls", index], message: "非法 redirect URL pattern" });
      }
    });
  }
});

export function normalizeClientSsoConfig(input: ClientSsoConfig): ClientSsoConfig {
  const config = ValidatedClientSsoConfigSchema.parse(input);
  const refresh = config.refreshToken;
  const refreshTokenConfig = refresh?.enabled
    ? {
        refreshToken: {
          enabled: true,
          ...(refresh.accessTokenTtlSeconds === undefined
            ? {}
            : { accessTokenTtlSeconds: refresh.accessTokenTtlSeconds }),
          ...(refresh.ttlSeconds === undefined ? {} : { ttlSeconds: refresh.ttlSeconds }),
        },
      }
    : {};
  if (config.protocol === ClientSsoProtocol.Oidc) {
    const methods = getClientSsoTokenEndpointAuthMethods(config);
    return {
      protocol: config.protocol,
      clientType: config.clientType,
      redirectUris: [...config.redirectUris].sort(),
      postLogoutRedirectUris: [...config.postLogoutRedirectUris].sort(),
      ...(config.backchannelLogoutUri === undefined
        ? {}
        : {
            backchannelLogoutUri: config.backchannelLogoutUri,
            backchannelLogoutSessionRequired: config.backchannelLogoutSessionRequired ?? false,
          }),
      allowedScopes: [...config.allowedScopes].sort(),
      ...(config.clientType === OidcClientType.Confidential && methods.length === 1
        ? { tokenEndpointAuthMethods: [...methods] }
        : {}),
      ...(isClientSsoPkceRequired(config) ? {} : { pkceRequired: false }),
      ...refreshTokenConfig,
    };
  }
  return {
    protocol: config.protocol,
    callbackEndpoints: config.callbackEndpoints.map((endpoint) => new URL(endpoint).href).sort(),
    validRedirectUrls: [...config.validRedirectUrls].sort(),
    subjectClaims: [...config.subjectClaims].sort(),
    ...refreshTokenConfig,
  };
}
