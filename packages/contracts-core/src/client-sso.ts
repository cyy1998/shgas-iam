import { z } from "zod";
import { OidcClientType, OidcScope, OidcTokenEndpointAuthMethod } from "./oidc/client";
import { SUBJECT_CLAIMS, SubjectClaim } from "./subject-claim";

export enum ClientSsoProtocol {
  Oidc = "oidc",
  CustomSso = "custom-sso",
}

const exactHttpUrl = z
  .string()
  .min(1)
  .refine(
    (value) => {
      if (value !== value.trim() || /[\s*{}#]/u.test(value)) return false;
      try {
        const url = new URL(value);
        return (
          ["http:", "https:"].includes(url.protocol) &&
          !url.hostname.includes("*") &&
          url.username === "" &&
          url.password === ""
        );
      } catch {
        return false;
      }
    },
    { message: "必须是无 fragment、通配符或凭据的完整 HTTP/HTTPS 地址", abort: true },
  );

// biome-ignore lint/suspicious/noControlCharactersInRegex: Reject characters that URL parsing can silently remove.
const unsafeNativeRedirectCharacters = /[\s\x00-\x1F\x7F*{}#]/u;
const reverseDnsScheme = /^[a-z][a-z0-9+.-]*\.[a-z0-9+.-]*[a-z0-9]:$/iu;
const exactPublicNativeRedirectUri = z.string().refine((value) => {
  if (unsafeNativeRedirectCharacters.test(value)) return false;
  const url = URL.parse(value);
  return (
    url !== null &&
    reverseDnsScheme.test(url.protocol) &&
    !/^[^:]+:\/\/[^/?]*@/u.test(value) &&
    url.username === "" &&
    url.password === ""
  );
}, "必须是无 fragment、通配符或凭据的反向域名 Scheme 地址");

function unique<T>(values: T[]) {
  return new Set(values).size === values.length;
}

function uniqueNormalizedUrls(values: string[]) {
  return unique(values.map((value) => new URL(value).href));
}

export const ClientSsoRefreshTokenConfigSchema = z
  .object({
    enabled: z.boolean(),
    accessTokenTtlSeconds: z.int().min(1).max(315_360_000).optional(),
    ttlSeconds: z.int().min(1).max(315_360_000).optional(),
  })
  .strict()
  .superRefine(({ accessTokenTtlSeconds, ttlSeconds }, ctx) => {
    if (accessTokenTtlSeconds !== undefined && ttlSeconds !== undefined && accessTokenTtlSeconds > ttlSeconds) {
      ctx.addIssue({
        code: "custom",
        path: ["accessTokenTtlSeconds"],
        message: "Access Token 有效期不得大于 Refresh Token 有效期",
      });
    }
  });
export type ClientSsoRefreshTokenConfig = z.infer<typeof ClientSsoRefreshTokenConfigSchema>;

export const DEFAULT_CONFIDENTIAL_OIDC_AUTH_METHODS = [
  OidcTokenEndpointAuthMethod.ClientSecretBasic,
  OidcTokenEndpointAuthMethod.ClientSecretPost,
] as const;

export const ClientSsoOidcConfigSchema = z
  .object({
    protocol: z.literal(ClientSsoProtocol.Oidc),
    clientType: z.enum(OidcClientType),
    redirectUris: z.array(z.string()).min(1).refine(unique, "地址不得重复"),
    postLogoutRedirectUris: z.array(z.string()).refine(unique, "地址不得重复"),
    backchannelLogoutUri: exactHttpUrl.optional(),
    backchannelLogoutSessionRequired: z.boolean().optional(),
    allowedScopes: z
      .array(z.enum(OidcScope))
      .min(1)
      .refine((scopes) => scopes.includes(OidcScope.OpenId), "必须包含 openid")
      .refine(unique, "scope 不得重复"),
    tokenEndpointAuthMethod: z.enum(OidcTokenEndpointAuthMethod).optional(),
    tokenEndpointAuthMethods: z
      .array(z.enum(OidcTokenEndpointAuthMethod))
      .min(1)
      .refine(unique, "认证方式不得重复")
      .optional(),
    pkceRequired: z.boolean().optional(),
    refreshToken: ClientSsoRefreshTokenConfigSchema.optional(),
  })
  .strict()
  .superRefine((config, ctx) => {
    if (config.backchannelLogoutUri !== undefined && !/^https?:\/\//u.test(config.backchannelLogoutUri)) {
      ctx.addIssue({
        code: "custom",
        path: ["backchannelLogoutUri"],
        message: "后端退出地址必须以 http:// 或 https:// 开头",
      });
    }
    if (config.backchannelLogoutSessionRequired !== undefined && config.backchannelLogoutUri === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["backchannelLogoutSessionRequired"],
        message: "设置会话要求时必须提供后端退出地址",
      });
    }
    const publicClient = config.clientType === OidcClientType.Public;
    for (const field of ["redirectUris", "postLogoutRedirectUris"] as const) {
      config[field].forEach((uri, index) => {
        if (exactHttpUrl.safeParse(uri).success) return;
        if (publicClient && exactPublicNativeRedirectUri.safeParse(uri).success) return;
        ctx.addIssue({
          code: "custom",
          path: [field, index],
          message: publicClient
            ? "必须是无 fragment、通配符或凭据的完整 HTTP/HTTPS 或反向域名 Scheme 地址"
            : "必须是无 fragment、通配符或凭据的完整 HTTP/HTTPS 地址",
        });
      });
    }
    const { tokenEndpointAuthMethod: method, tokenEndpointAuthMethods: methods } = config;
    if (method !== undefined && methods !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["tokenEndpointAuthMethods"],
        message: "单个认证方式与认证方式列表不能同时设置",
      });
    }
    const allowed: readonly OidcTokenEndpointAuthMethod[] = publicClient
      ? [OidcTokenEndpointAuthMethod.None]
      : DEFAULT_CONFIDENTIAL_OIDC_AUTH_METHODS;
    const configured = method === undefined ? methods : [method];
    if (configured?.some((value) => !allowed.includes(value))) {
      ctx.addIssue({
        code: "custom",
        path: [methods ? "tokenEndpointAuthMethods" : "tokenEndpointAuthMethod"],
        message: "认证方式与 OIDC 客户端类型不匹配",
      });
    }
    if (publicClient && config.pkceRequired === false) {
      ctx.addIssue({ code: "custom", path: ["pkceRequired"], message: "Public 客户端必须启用 PKCE" });
    }
  });

export const ClientSsoCustomConfigSchema = z
  .object({
    protocol: z.literal(ClientSsoProtocol.CustomSso),
    callbackEndpoints: z.array(exactHttpUrl).min(1).refine(uniqueNormalizedUrls, "回调地址不得重复"),
    validRedirectUrls: z.array(z.string().trim().min(1)).min(1).refine(unique, "地址不得重复"),
    subjectClaims: z
      .array(z.enum(SUBJECT_CLAIMS))
      .min(1)
      .refine((claims) => claims.includes(SubjectClaim.SubjectIdentifier), "必须包含 subjectIdentifier")
      .refine(unique, "claim 不得重复"),
    refreshToken: ClientSsoRefreshTokenConfigSchema.optional(),
  })
  .strict();

export const ClientSsoConfigSchema = z.discriminatedUnion("protocol", [
  ClientSsoOidcConfigSchema,
  ClientSsoCustomConfigSchema,
]);
export type ClientSsoConfig = z.infer<typeof ClientSsoConfigSchema>;

export function isClientSsoRefreshTokenEnabled(config: ClientSsoConfig): boolean {
  return config.refreshToken?.enabled === true;
}

type ClientSsoOidcConfig = z.infer<typeof ClientSsoOidcConfigSchema>;

export function getClientSsoTokenEndpointAuthMethods(
  config: ClientSsoOidcConfig,
): readonly OidcTokenEndpointAuthMethod[] {
  if (config.clientType === OidcClientType.Public) return [OidcTokenEndpointAuthMethod.None];
  const { tokenEndpointAuthMethod, tokenEndpointAuthMethods } = config;
  if (tokenEndpointAuthMethods) {
    return DEFAULT_CONFIDENTIAL_OIDC_AUTH_METHODS.filter((method) => tokenEndpointAuthMethods.includes(method));
  }
  return tokenEndpointAuthMethod ? [tokenEndpointAuthMethod] : DEFAULT_CONFIDENTIAL_OIDC_AUTH_METHODS;
}

export function isClientSsoTokenEndpointAuthMethodAllowed(
  config: ClientSsoOidcConfig,
  method: OidcTokenEndpointAuthMethod,
): boolean {
  return getClientSsoTokenEndpointAuthMethods(config).includes(method);
}

export function isClientSsoPkceRequired(config: ClientSsoOidcConfig) {
  return config.clientType === OidcClientType.Public || config.pkceRequired !== false;
}

export function matchesRegisteredOidcRedirectUri(config: ClientSsoOidcConfig, requestedUri: string) {
  if (config.redirectUris.includes(requestedUri)) return true;
  if (config.clientType !== OidcClientType.Public || unsafeNativeRedirectCharacters.test(requestedUri)) return false;

  // Compare the raw URI with only the port removed. URL normalizes the default port and paths.
  const loopback = /^(http:\/\/(?:127\.0\.0\.1|\[::1\])):([0-9]+)(\/[^\\]*)$/iu.exec(requestedUri);
  if (!loopback) return false;
  const [, authority, port, pathAndQuery] = loopback;
  const portNumber = Number(port);
  return (
    portNumber >= 1 &&
    portNumber <= 65535 &&
    URL.parse(requestedUri) !== null &&
    config.redirectUris.includes(`${authority}${pathAndQuery}`)
  );
}

export function matchesRegisteredOidcOrigin(redirectUris: readonly string[], origin: string | undefined) {
  if (!origin || origin === "null") return false;
  return redirectUris.some((uri) => {
    const url = URL.parse(uri);
    return url !== null && (url.protocol === "http:" || url.protocol === "https:") && url.origin === origin;
  });
}
