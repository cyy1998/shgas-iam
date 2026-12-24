import { randomBytes } from "node:crypto";
import type { SessionScope } from "@backend/identity/session-kernel/core";
import {
  resolveOptionalPermittedRootSession,
  SubjectAccessUnavailableError,
} from "@backend/identity/subject-access/core";
import { BadRequestError } from "@backend/platform/runtime/errors";
import { PKCE_VALUE_PATTERN } from "@backend/platform/runtime/pkce";
import { z } from "zod";
import {
  authenticationDecision,
  authenticationSchema,
  type ContinuationOptions,
  type ContinuationReader,
  type LoginBrowser,
  loginInspection,
} from "../../authentication-continuation";
import { codeFields } from "../../authorization-code";
import { acquireCustomSsoClient } from "../internal/traffic-gate";

const acceptedSchema = z
  .object({
    clientCode: z.string().min(1),
    redirectUrl: z.url(),
    callbackEndpoint: z.url(),
    state: z.string().optional(),
    codeChallenge: z.string().regex(PKCE_VALUE_PATTERN).optional(),
    codeChallengeMethod: z.literal("S256").optional(),
    prompt: z.enum(["none", "login"]).optional(),
    maxAge: z.number().int().nonnegative().optional(),
  })
  .strict()
  .refine(
    ({ codeChallenge, codeChallengeMethod }) => (codeChallenge === undefined) === (codeChallengeMethod === undefined),
  );
export type AcceptedAuthorization = z.infer<typeof acceptedSchema>;
export const codeRecordSchema = acceptedSchema.safeExtend({
  ...codeFields.shape,
  protocol: z.literal("custom_sso"),
});
export type CustomSsoCodeRecord = z.infer<typeof codeRecordSchema>;
export const continuationSchema = z.strictObject({
  version: z.literal(2),
  authorization: acceptedSchema,
  authentication: authenticationSchema,
});
export type CustomSsoContinuation = z.infer<typeof continuationSchema>;

export const randomHandle = () => randomBytes(32).toString("base64url");

export type LoginContinuationInput = LoginBrowser & { continuation: string };

export function createCustomSsoAuthorizationContext(
  options: ContinuationOptions,
  state: ContinuationReader<CustomSsoContinuation>,
) {
  function client(clientCode: string) {
    return acquireCustomSsoClient(options.clients, clientCode);
  }
  async function continuation(handle: string, { browserBinding }: LoginBrowser) {
    const record = await state.readContinuation(handle, browserBinding ?? "");
    if (!record) throw new BadRequestError("登录请求已失效，请返回应用重新发起登录");
    const accepted = record.saved.authorization;
    const snapshot = await client(accepted.clientCode);
    if (
      !snapshot.ssoConfig.callbackEndpoints.some((endpoint) => new URL(endpoint).href === accepted.callbackEndpoint)
    ) {
      throw new BadRequestError("登录请求已失效，请返回应用重新发起登录");
    }
    return { ...record, client: snapshot };
  }
  async function root(sessions: SessionScope, token?: string | Buffer, failOnIdentityMismatch = false) {
    const outcome = await resolveOptionalPermittedRootSession(sessions, token);
    switch (outcome.status) {
      case "resolved":
        return outcome.observation;
      case "absent":
        return null;
      case "storage_error":
        throw new SubjectAccessUnavailableError();
      case "denied":
        if (failOnIdentityMismatch && outcome.error.reason === "identity_mismatch") {
          throw new SubjectAccessUnavailableError(outcome.error);
        }
        return null;
    }
  }
  return {
    client,
    continuation,
    root,
    async inspectLoginContinuation(handle: string, browser: LoginBrowser) {
      const record = await continuation(handle, browser);
      const parent = await options.kernel.run((sessions) => root(sessions, browser.globalSessionToken, true));
      return loginInspection(record, authenticationDecision(record.saved, parent), parent, browser.globalSessionToken);
    },
  };
}
