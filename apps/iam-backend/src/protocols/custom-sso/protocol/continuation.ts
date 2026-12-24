import { randomBytes } from "node:crypto";
import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import type { SessionKernel, SessionScope } from "@backend/identity/session-kernel/core";
import {
  resolveOptionalPermittedRootSession,
  SubjectAccessUnavailableError,
} from "@backend/identity/subject-access/core";
import { BadRequestError } from "@backend/platform/runtime/errors";
import { PKCE_VALUE_PATTERN } from "@backend/platform/runtime/pkce";
import { ContinuationHandleSchema } from "@iam/contracts-auth";
import { z } from "zod";
import { authenticationDecision, authenticationSchema } from "../../authentication-continuation";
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
  version: z.literal(1),
  protocol: z.literal("custom_sso"),
  codeId: ContinuationHandleSchema,
  userSessionId: z.uuid(),
  clientSessionId: z.uuid(),
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
});
export type CustomSsoCodeRecord = z.infer<typeof codeRecordSchema>;
export const continuationSchema = z.strictObject({
  version: z.literal(2),
  authorization: acceptedSchema,
  authentication: authenticationSchema,
});
export type CustomSsoContinuation = z.infer<typeof continuationSchema>;

export const randomHandle = () => randomBytes(32).toString("base64url");

interface CustomSsoContinuationOptions {
  kernel: SessionKernel;
  clients: ClientSnapshotReader;
}

export interface LoginContinuationInput {
  continuation: string;
  globalSessionToken?: string;
  browserBinding?: string;
}

export interface CustomSsoContinuationReader {
  readContinuation(
    handle: string,
    binding: string,
  ): Promise<{ saved: CustomSsoContinuation; expiresAt: number } | null>;
}

export function createCustomSsoAuthorizationContext(
  options: CustomSsoContinuationOptions,
  state: CustomSsoContinuationReader,
) {
  function client(clientCode: string) {
    return acquireCustomSsoClient(options.clients, clientCode);
  }
  async function continuation(handle: string, browserBinding?: string) {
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
    async inspectLoginContinuation(input: LoginContinuationInput) {
      const { saved, client: snapshot, expiresAt } = await continuation(input.continuation, input.browserBinding);
      const parent = await options.kernel.run((sessions) => root(sessions, input.globalSessionToken, true));
      const decision = authenticationDecision(saved, parent);
      return {
        clientCode: saved.authorization.clientCode,
        clientName: snapshot.clientName,
        expiresAt,
        saved,
        decision,
        clearGlobalSessionCookie: !parent && Boolean(input.globalSessionToken),
        ...(parent && decision === "login" ? { existingSessionToken: input.globalSessionToken } : {}),
      };
    },
  };
}
