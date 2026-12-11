import { z } from "@hono/zod-openapi";
import { LoginPageGuardDecision } from "@iam/contracts-auth";
import { ClientCodeSchema } from "@iam/contracts-core";
import { CustomSsoSubjectProjectionSchema } from "./custom-sso-subject.schema";

export const LoginPageGuardResultSchema = z
  .object({
    decision: z.enum([LoginPageGuardDecision.Continue, LoginPageGuardDecision.Login]),
    clientCode: ClientCodeSchema,
    clientName: z.string(),
  })
  .strict()
  .openapi("LoginPageGuardResult");

export const SSOMetaInfoSchema = z
  .object({
    authorizationEndpoint: z.url().openapi({
      description: "Authorize endpoint composed from IAM_SSO_API_SSO_ORIGIN and IAM_SSO_API_AUTHORIZATION_ENDPOINT.",
      example: "https://iam.example.com/sso/authorize",
    }),
    logoutEndpoint: z.url().openapi({
      description: "Logout endpoint composed from IAM_SSO_API_SSO_ORIGIN and IAM_SSO_API_LOGOUT_ENDPOINT.",
      example: "https://iam.example.com/sso/logout",
    }),
    thirdPartyOAEndpoint: z.url().openapi({
      description:
        "Third-party OA endpoint composed from IAM_SSO_API_SSO_ORIGIN and IAM_SSO_API_THIRDPARTY_OA_ENDPOINT.",
      example: "https://iam.example.com/sso/thirdparty/oa",
    }),
    tokenRefreshEndpoint: z.url().optional(),
  })
  .openapi("SSOMetaInfo");

export const SsoTokenResultSchema = z
  .object({
    sid: z.string().min(1),
    ttl: z.number().int().positive(),
    subject: CustomSsoSubjectProjectionSchema,
    state: z.string().optional(),
    refreshToken: z.string().min(1).optional(),
    refreshTtl: z.number().int().positive().optional(),
  })
  .strict()
  .openapi("SsoTokenResult");

export const SsoTokenRefreshResultSchema = z
  .object({
    sid: z.string().min(1),
    ttl: z.number().int().positive(),
    refreshToken: z.string().min(1),
    refreshTtl: z.number().int().positive(),
  })
  .strict()
  .openapi("SsoTokenRefreshResult");
