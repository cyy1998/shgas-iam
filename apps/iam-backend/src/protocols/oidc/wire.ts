import { createHash, randomBytes } from "node:crypto";
import { PKCE_VALUE_PATTERN } from "@backend/platform/runtime/pkce";
import { ContinuationHandleSchema } from "@iam/contracts-auth";
import { ClientCodeSchema } from "@iam/contracts-core";
import { z } from "zod";

export const OidcResponseModeSchema = z.enum(["query", "fragment", "form_post"]);
export type OidcResponseMode = z.infer<typeof OidcResponseModeSchema>;
export const OidcErrorSchema = z.object({ error: z.string(), error_description: z.string() }).strict();
export type OidcErrorResponse = z.infer<typeof OidcErrorSchema>;
export const OidcLoginGuardSchema = z
  .object({
    decision: z.enum(["continue", "login"]),
    clientCode: ClientCodeSchema,
    clientName: z.string(),
    reauth: z.boolean().optional(),
  })
  .strict();
export const OidcReturnHandleSchema = ContinuationHandleSchema;
export const OidcTokenResponseSchema = z
  .object({
    access_token: z.string(),
    token_type: z.literal("Bearer"),
    expires_in: z.number().int().positive(),
    id_token: z.string().optional(),
    scope: z.string(),
    refresh_token: z.string().optional(),
  })
  .strict();
export type OidcTokenResponse = z.infer<typeof OidcTokenResponseSchema>;

export const OidcIntrospectionResponseSchema = z.discriminatedUnion("active", [
  z.strictObject({ active: z.literal(false) }),
  z.strictObject({
    active: z.literal(true),
    sub: z.string().min(1),
    client_id: z.string().min(1),
    aud: z.string().min(1),
    scope: z.string().min(1),
    iss: z.url(),
    exp: z.number().int(),
    iat: z.number().int(),
    token_type: z.enum(["Bearer", "refresh_token"]),
    jti: z.string().min(1),
  }),
]);
export type OidcIntrospectionResponse = z.infer<typeof OidcIntrospectionResponseSchema>;

export const OidcAuthorizationResponseSchema = z
  .object({
    redirectUri: z.url(),
    responseMode: OidcResponseModeSchema,
    parameters: z.union([
      z.object({ code: z.string(), state: z.string().optional(), iss: z.url() }).strict(),
      OidcErrorSchema.extend({ state: z.string().optional(), iss: z.url(), error_uri: z.url().optional() }).strict(),
    ]),
  })
  .strict();
export type OidcAuthorizationResponse = z.infer<typeof OidcAuthorizationResponseSchema>;

export const randomHandle = () => randomBytes(32).toString("base64url");
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const digestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const completionDigestSchema = z.string().regex(/^(?:[a-f0-9]{64}|qr:[a-f0-9]{64}:(?:[a-f0-9]{64})?)$/u);
export function parseCompletionDigest(value: string | null) {
  if (value === null) return { root: "", guard: "" };
  const digest = completionDigestSchema.parse(value);
  if (!digest.startsWith("qr:")) return { root: "", guard: digest };
  const [, root = "", guard = ""] = digest.split(":");
  return { root, guard };
}

export const acceptedAuthorizationSchema = z
  .object({
    issuer: z.url(),
    clientId: z.string().min(1),
    redirectUri: z.url(),
    scope: z.string().min(1),
    state: z.string().min(1).optional(),
    responseMode: OidcResponseModeSchema,
    codeChallenge: z.string().regex(PKCE_VALUE_PATTERN).optional(),
    codeChallengeMethod: z.literal("S256").optional(),
    nonce: z.string().optional(),
    prompt: z.string(),
    maxAge: z.number().int().nonnegative().optional(),
  })
  .strict()
  .refine(
    ({ codeChallenge, codeChallengeMethod }) => (codeChallenge === undefined) === (codeChallengeMethod === undefined),
    "PKCE challenge and method must be provided together",
  );
export type AcceptedAuthorization = z.infer<typeof acceptedAuthorizationSchema>;
export const codeRecordSchema = acceptedAuthorizationSchema.safeExtend({
  version: z.literal(1),
  protocol: z.literal("oidc"),
  codeId: OidcReturnHandleSchema,
  userSessionId: z.uuid(),
  clientSessionId: z.uuid(),
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
});
export type OidcCodeRecord = z.infer<typeof codeRecordSchema>;

export const continuationSchema = z
  .object({
    version: z.literal(1),
    authorization: acceptedAuthorizationSchema,
    uiLocales: z.string().optional(),
    browserDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    completionDigest: completionDigestSchema.nullable(),
    reauthFrom: z
      .object({
        userSessionId: z.uuid(),
        authTime: z.number().int().nonnegative(),
      })
      .strict()
      .optional(),
    expiresAt: z.number().int().positive(),
  })
  .strict();
export type OidcContinuation = z.infer<typeof continuationSchema>;

export {
  codeDigest,
  parseAuthorizationCode as parseOidcCode,
} from "../authorization-code";

export const logoutRecordSchema = z
  .object({
    issuer: z.url(),
    version: z.literal(1),
    clientId: z.string().min(1).nullable(),
    hint: z
      .object({ digest: z.string().regex(/^[a-f0-9]{64}$/u), subjectIdentifier: z.string().min(1) })
      .strict()
      .nullable(),
    redirectUri: z.url().nullable(),
    state: z.string().nullable(),
    uiLocales: z.string().optional(),
    browserDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    csrfDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    expiresAt: z.number().int().positive(),
  })
  .strict();
export type OidcLogoutRecord = z.infer<typeof logoutRecordSchema>;
