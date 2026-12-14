import { createHash, randomBytes } from "node:crypto";
import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import type { SessionKernel } from "@backend/identity/session-kernel/core";
import {
  requireSubjectAccessOperation,
  resolveOptionalPermittedRootSession,
  type SubjectAccessOperation,
  SubjectAccessUnavailableError,
} from "@backend/identity/subject-access/core";
import { BadRequestError } from "@backend/platform/runtime/errors";
import { PKCE_VALUE_PATTERN } from "@backend/platform/runtime/pkce";
import { needsContinuationReauthentication } from "@backend/platform/runtime/reauth";
import { ContinuationHandleSchema } from "@iam/contracts-auth";
import { z } from "zod";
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
  userSessionInstance: z.uuid(),
  clientSessionInstance: z.uuid(),
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
});
export type CustomSsoCodeRecord = z.infer<typeof codeRecordSchema>;
export const pendingAuthorizationSchema = acceptedSchema.safeExtend({
  reauthFrom: z
    .object({ userSessionId: z.uuid(), instance: z.uuid(), authTime: z.number().int().nonnegative() })
    .strict()
    .optional(),
});
export type PendingAuthorization = z.infer<typeof pendingAuthorizationSchema>;
export const continuationSchema = pendingAuthorizationSchema.safeExtend({
  browserDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  expiresAt: z.number().int().positive(),
});

export const randomHandle = () => randomBytes(32).toString("base64url");
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");

const codeLocatorSchema = z.tuple([ContinuationHandleSchema, z.uuid(), z.uuid()]);

export function parseAuthorizationCode(code: string) {
  if (code.length > 200) return null;
  const parsed = codeLocatorSchema.safeParse(code.split("."));
  if (!parsed.success) return null;
  const [codeId, userSessionId, clientSessionId] = parsed.data;
  return { codeId, userSessionId, clientSessionId };
}

export type CodeLocator = NonNullable<ReturnType<typeof parseAuthorizationCode>>;

export function codeDigest(clientCode: string, { codeId, userSessionId, clientSessionId }: CodeLocator) {
  return digest(JSON.stringify([clientCode, userSessionId, clientSessionId, codeId]));
}

interface CustomSsoContinuationOptions {
  kernel: SessionKernel<SubjectAccessOperation>;
  clients: ClientSnapshotReader;
}

export interface LoginContinuationInput {
  continuation: string;
  globalSessionToken?: string;
  browserBinding?: string;
}

export interface CustomSsoContinuationReader {
  readContinuation(handle: string, binding: string): Promise<(PendingAuthorization & { expiresAt: number }) | null>;
}

export function createCustomSsoAuthorizationContext(
  options: CustomSsoContinuationOptions,
  state: CustomSsoContinuationReader,
) {
  return {
    forOperation(operation: SubjectAccessOperation) {
      requireSubjectAccessOperation(operation);
      const sessions = options.kernel.forOperation(operation);
      function client(clientCode: string) {
        return acquireCustomSsoClient(options.clients, clientCode);
      }
      async function continuation(handle: string, browserBinding?: string) {
        const saved = await state.readContinuation(handle, browserBinding ?? "");
        if (!saved) throw new BadRequestError("登录请求已失效，请返回应用重新发起登录");
        const { expiresAt, reauthFrom, ...accepted } = saved;
        const snapshot = await client(accepted.clientCode);
        if (
          !snapshot.ssoConfig.callbackEndpoints.some((endpoint) => new URL(endpoint).href === accepted.callbackEndpoint)
        ) {
          throw new BadRequestError("登录请求已失效，请返回应用重新发起登录");
        }
        return { accepted, client: snapshot, expiresAt, reauthFrom };
      }
      async function root(token?: string, failOnIdentityMismatch = false) {
        const outcome = await resolveOptionalPermittedRootSession(sessions, operation, token);
        switch (outcome.status) {
          case "resolved":
            return outcome.observation;
          case "absent":
          case "disabled":
          case "unauthorized":
            return null;
          case "corrupt":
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
          const {
            accepted,
            client: snapshot,
            expiresAt,
            reauthFrom,
          } = await continuation(input.continuation, input.browserBinding);
          const parent = await root(input.globalSessionToken, true);
          const reauth = parent !== null && needsContinuationReauthentication(accepted.maxAge, reauthFrom, parent);
          return {
            clientCode: accepted.clientCode,
            clientName: snapshot.clientName,
            expiresAt,
            root: reauth ? null : parent,
            ...(reauth ? { existingSessionToken: input.globalSessionToken } : {}),
          };
        },
      };
    },
  };
}
