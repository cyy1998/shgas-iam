import { Buffer } from "node:buffer";
import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import {
  type OnlineRefreshIssuanceLifetime,
  resolveOnlineRefreshLifetimes,
} from "@backend/identity/refresh-token-family/online-session";
import type { ClientSessionTarget, RevocationResult, SessionKernel } from "@backend/identity/session-kernel/core";
import type { SubjectAccessOperation } from "@backend/identity/subject-access/core";
import { requireSubjectAccessOperation, SubjectAccessUnavailableError } from "@backend/identity/subject-access/core";
import { AuthzUnauthorizedError, BadRequestError } from "@backend/platform/runtime/errors";
import { pickObservabilityContext } from "@backend/platform/runtime/observability";
import { verifyPkceS256 } from "@backend/platform/runtime/pkce";
import type { SubjectClaimName } from "@iam/contracts-core";
import { ClientSsoProtocol, ClientStatus, isClientSsoRefreshTokenEnabled, SubjectClaim } from "@iam/contracts-core";
import type { CustomSsoSubjectProjection } from "@iam/contracts-core/custom-sso-wire";
import { resolveCustomSsoSubjectProjection } from "@iam/contracts-core/custom-sso-wire";
import type { PermittedClientSubjectProjectionService } from "@iam/contracts-core/subject-projection";
import { parseSubjectClaimSelection, SUBJECT_CLAIM_CATALOG } from "@iam/contracts-core/subject-projection";
import type { AuditLogInput, AuditRequestContext } from "@iam/contracts-directory/audit";
import { z } from "zod";
import { CustomSsoStateUnavailableError } from "../authorization.error";
import {
  CustomSsoClientAuthError,
  CustomSsoClientAuthRateLimitedError,
  createCustomSsoClientAuthGate,
} from "../client-auth";
import { buildIndependentLoginSuccessAudit, withRequestContext } from "../internal/audit";
import { acquireCustomSsoClient } from "../internal/traffic-gate";
import { codeDigest, codeRecordSchema, parseAuthorizationCode, randomHandle } from "./continuation";
import type { CustomSsoProtocolStores } from "./ports";
import {
  type CustomSsoRefreshEffect,
  CustomSsoRefreshFailure,
  type CustomSsoRefreshOutcome,
  type CustomSsoRefreshResult,
  classifyCustomSsoFailure,
  executeCustomSsoRefresh,
} from "./refresh";
import {
  authenticateCustomSsoToken,
  matchesSessionInstances,
  resolvePermittedClientSession,
} from "./token-authentication";

export interface CustomSsoOperationsCoreOptions {
  kernel: SessionKernel<SubjectAccessOperation>;
  clients: ClientSnapshotReader;
  credentials: {
    authenticate: (clientCode: string, secret: string) => Promise<{ clientCode: string } | null>;
  };
  projection: PermittedClientSubjectProjectionService<SubjectAccessOperation>;
  tokenTtlSeconds: number;
  refreshAccessTokenTtlSeconds?: number;
  refreshTokenTtlSeconds?: number;
  refreshTokenGraceWindowMs?: number;
  business?: {
    audit: { recordAuditLog: (input: AuditLogInput) => Promise<void> };
    logger: { warn: (fields: Record<string, unknown>, message: string) => void };
  };
  /** Maximum wait for each synchronous compensation or revocation. */
  failureEffectTimeoutMs?: number;
}
export interface CustomSsoExchangeResult {
  sid: string;
  ttl: number;
  subject: CustomSsoSubjectProjection;
  state?: string;
  refreshToken?: string;
  refreshTtl?: number;
}
export type CustomSsoCodeConsumption = "not_attempted" | "consumed" | "missing" | "corrupt" | "unknown";

export type CustomSsoExchangeEffect =
  | { kind: "none" }
  | { kind: "token_compensated"; status: "removed" | "missing" | "replaced" }
  | { kind: "replay_token_revoked"; status: "removed" | "missing" | "unknown" }
  | { kind: "client_session_revoked"; revocation: RevocationResult };

export class CustomSsoExchangeFailure extends Error {
  readonly failureCode: string;

  constructor(
    readonly failure: unknown,
    readonly consumption: CustomSsoCodeConsumption,
    readonly effect: CustomSsoExchangeEffect,
  ) {
    super("Custom SSO exchange failed", { cause: failure });
    this.failureCode = classifyCustomSsoFailure(failure);
  }
}

export type { CustomSsoRefreshEffect, CustomSsoRefreshOutcome, CustomSsoRefreshResult };
export { CustomSsoRefreshFailure };

export function createCustomSsoOperationsCore(
  options: CustomSsoOperationsCoreOptions,
  stores: Omit<CustomSsoProtocolStores, "codes">,
) {
  const tokenTtl = z.number().int().positive().parse(options.tokenTtlSeconds);
  const defaultRefreshAccessTtl = z
    .int()
    .positive()
    .parse(options.refreshAccessTokenTtlSeconds ?? Math.min(900, tokenTtl));
  const defaultRefreshTtl = z
    .int()
    .positive()
    .parse(options.refreshTokenTtlSeconds ?? 86_400);
  const graceWindowMs = options.refreshTokenGraceWindowMs ?? 5_000;
  const failureTimeout = z
    .number()
    .int()
    .min(1)
    .max(5000)
    .parse(options.failureEffectTimeoutMs ?? 1000);
  async function bounded<T, const F = T>(effect: () => Promise<T>, fallback: F): Promise<T | F> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.resolve()
          .then(effect)
          .catch(() => fallback),
        new Promise<F>((resolve) => {
          timer = setTimeout(resolve, failureTimeout, fallback);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  const { exchange, refreshTokens, clientAuthRateLimiter } = stores;
  const clientAuth = createCustomSsoClientAuthGate({
    credentials: options.credentials,
    rateLimiter: clientAuthRateLimiter,
  });
  return {
    forOperation(operation: SubjectAccessOperation) {
      requireSubjectAccessOperation(operation);
      const sessions = options.kernel.forOperation(operation);
      const permitted = (target: ClientSessionTarget) => resolvePermittedClientSession(sessions, operation, target);
      const authenticateToken = (bearer: string, clientCode: string) =>
        authenticateCustomSsoToken({
          sessions,
          operation,
          clients: options.clients,
          bearer,
          clientCode,
        });
      async function project(
        clientCode: string,
        access: Awaited<ReturnType<typeof permitted>>,
        claims: readonly SubjectClaimName[],
      ) {
        return await resolveCustomSsoSubjectProjection(
          { resolve: (input) => options.projection.resolve(input, operation) },
          {
            subjectIdentifier: access.observation.userSession.subjectIdentifier,
            clientCode,
            selection: parseSubjectClaimSelection({ catalogVersion: SUBJECT_CLAIM_CATALOG.version, claims }),
          },
        );
      }
      return {
        async exchange<T = CustomSsoExchangeResult>(
          input: {
            clientCode: string;
            clientSecret: string;
            clientIp: string;
            code: string;
            redirectUri: unknown;
            codeVerifier?: string;
            invalidParameters?: boolean;
            requestContext?: AuditRequestContext;
          },
          deliver?: (result: CustomSsoExchangeResult) => Promise<T> | T,
        ): Promise<T | CustomSsoExchangeResult> {
          try {
            await clientAuth.authenticate(input.clientCode, input.clientSecret, input.clientIp);
          } catch (failure) {
            if (failure instanceof CustomSsoClientAuthError || failure instanceof CustomSsoClientAuthRateLimitedError) {
              throw failure;
            }
            throw new CustomSsoExchangeFailure(failure, "not_attempted", { kind: "none" });
          }
          const { ssoConfig: config } = await acquireCustomSsoClient(options.clients, input.clientCode).catch(
            (failure: unknown) => {
              throw new CustomSsoExchangeFailure(failure, "not_attempted", { kind: "none" });
            },
          );
          if (input.invalidParameters || !z.url().safeParse(input.redirectUri).success)
            throw new CustomSsoExchangeFailure(new BadRequestError(), "not_attempted", { kind: "none" });
          const locator = parseAuthorizationCode(input.code);
          if (!locator)
            throw new CustomSsoExchangeFailure(new BadRequestError("非法 Code"), "not_attempted", { kind: "none" });
          const target = {
            userSessionId: locator.userSessionId,
            clientSessionId: locator.clientSessionId,
            clientId: input.clientCode,
          };
          if (!(await sessions.hasClientBinding(target)))
            throw new CustomSsoExchangeFailure(new BadRequestError("非法 Code"), "not_attempted", { kind: "none" });
          let consumed = false;
          let tokenWritten = false;
          try {
            const taken = await exchange(
              {
                protocol: "custom_sso",
                clientCode: input.clientCode,
                codeDigest: Buffer.from(codeDigest(input.clientCode, locator), "hex"),
              },
              async (tx, payload) => {
                consumed = true;
                const parsed = codeRecordSchema.safeParse({ ...payload, codeId: locator.codeId });
                if (!parsed.success)
                  throw new CustomSsoExchangeFailure(new CustomSsoStateUnavailableError("corrupt"), "corrupt", {
                    kind: "none",
                  });
                const code = parsed.data;
                if (
                  code.clientCode !== input.clientCode ||
                  codeDigest(code.clientCode, code) !== codeDigest(input.clientCode, locator) ||
                  code.issuedAt > Date.now() ||
                  code.expiresAt <= Date.now() ||
                  code.expiresAt <= code.issuedAt
                ) {
                  throw new BadRequestError("Code 原实例已失效");
                }
                if (
                  code.redirectUrl !== input.redirectUri ||
                  !config.callbackEndpoints.some((endpoint) => new URL(endpoint).href === code.callbackEndpoint)
                ) {
                  throw new BadRequestError("Code 重定向地址或回调地址不匹配");
                }
                const { codeVerifier } = input;
                const pkceMatches =
                  code.codeChallenge === undefined
                    ? codeVerifier === undefined
                    : codeVerifier !== undefined && verifyPkceS256(codeVerifier, code.codeChallenge);
                if (!pkceMatches) throw new BadRequestError("Code PKCE 参数不匹配");
                const access = await resolvePermittedClientSession(
                  options.kernel.forOperation(operation, tx),
                  operation,
                  target,
                );
                const { userSession, clientSession } = access.observation;
                if (
                  !matchesSessionInstances(code, access.observation) ||
                  code.expiresAt > userSession.expiresAt ||
                  code.expiresAt > clientSession.expiresAt
                ) {
                  throw new BadRequestError("Code 原实例已失效");
                }
                const subject = await project(input.clientCode, access, config.subjectClaims);
                const refreshEnabled = isClientSsoRefreshTokenEnabled(config);
                let accessLifetime: OnlineRefreshIssuanceLifetime;
                let refreshLifetime: OnlineRefreshIssuanceLifetime | undefined;
                if (refreshEnabled) {
                  const lifetimes = await resolveOnlineRefreshLifetimes(sessions, access.observation, {
                    accessTtlSeconds: config.refreshToken?.accessTokenTtlSeconds ?? defaultRefreshAccessTtl,
                    refreshTtlSeconds: config.refreshToken?.ttlSeconds ?? defaultRefreshTtl,
                  });
                  if (!lifetimes) throw new AuthzUnauthorizedError();
                  accessLifetime = lifetimes.access;
                  refreshLifetime = lifetimes.refresh;
                } else {
                  accessLifetime = await sessions.getIssuanceLifetime(access.observation, tokenTtl);
                  if (accessLifetime.remainingSeconds <= 0) throw new AuthzUnauthorizedError();
                }
                const bearer = `cs_${randomHandle()}`;
                const refresh = refreshLifetime
                  ? {
                      refreshToken: refreshTokens.generateBearer(),
                      ttlSeconds: refreshLifetime.remainingSeconds,
                      metadata: {},
                    }
                  : undefined;
                const refreshFields = refresh
                  ? { refreshToken: refresh.refreshToken, refreshTtl: refresh.ttlSeconds }
                  : {};
                const result = {
                  sid: bearer,
                  ttl: accessLifetime.remainingSeconds,
                  subject,
                  ...refreshFields,
                  ...(code.state === undefined ? {} : { state: code.state }),
                };
                return {
                  access: {
                    protocol: "custom_sso" as const,
                    bearer,
                    lifetime: accessLifetime,
                    ttlSeconds: accessLifetime.remainingSeconds,
                  },
                  refresh,
                  deliver: async () => {
                    tokenWritten = true;
                    if (options.business) {
                      try {
                        await options.business.audit.recordAuditLog(
                          withRequestContext(
                            input.requestContext,
                            buildIndependentLoginSuccessAudit(
                              access.observation.userSession.subjectIdentifier,
                              input.clientCode,
                            ),
                          ),
                        );
                      } catch {
                        options.business.logger.warn(
                          {
                            clientCode: input.clientCode,
                            operation: "independent_login_audit",
                            outcome: "audit_failed",
                            ...pickObservabilityContext(input.requestContext),
                          },
                          "custom sso independent login audit after-effect failed",
                        );
                      }
                    }
                    const delivered = deliver ? await deliver(result) : result;
                    await clientAuth.clear(input.clientCode, input.clientIp);
                    return delivered;
                  },
                };
              },
              () => new AuthzUnauthorizedError(),
            );
            if (taken.kind !== "issued")
              throw new CustomSsoExchangeFailure(
                new BadRequestError("Code 已失效，请重新授权"),
                "missing",
                taken.kind === "replayed" && taken.issuedTokenDigest
                  ? { kind: "replay_token_revoked", status: taken.tokenRevoked ? "removed" : "missing" }
                  : { kind: "none" },
              );
            return taken.value;
          } catch (failure) {
            if (failure instanceof CustomSsoExchangeFailure) throw failure;
            // Preserve the transport effect when the savepoint removes a prepared token.
            throw new CustomSsoExchangeFailure(
              failure,
              consumed ? "consumed" : "unknown",
              tokenWritten ? { kind: "token_compensated", status: "removed" } : { kind: "none" },
            );
          }
        },
        async refresh<T = CustomSsoRefreshResult>(
          input: {
            clientCode: string;
            clientSecret: string;
            clientIp: string;
            refreshToken: string;
            invalidParameters?: boolean;
          },
          deliver?: (result: CustomSsoRefreshResult) => Promise<T> | T,
        ): Promise<T | CustomSsoRefreshResult> {
          return await executeCustomSsoRefresh({
            input,
            deliver,
            clientAuth,
            clients: options.clients,
            sessions,
            refreshTokens,
            defaults: {
              accessTtlSeconds: defaultRefreshAccessTtl,
              refreshTtlSeconds: defaultRefreshTtl,
              graceWindowMs,
            },
            bounded,
            permitted,
          });
        },
        async logout(bearer: string) {
          const token = await sessions.findLogoutTarget(bearer, "custom_sso");
          if (!token?.clientCode) return false;
          const { clientCode } = token;
          const client = await options.clients.acquire(clientCode);
          if (
            client.kind !== "present" ||
            client.value.clientCode !== clientCode ||
            client.value.status === ClientStatus.Disable ||
            !client.value.ssoEnabled ||
            client.value.ssoConfig?.protocol !== ClientSsoProtocol.CustomSso
          ) {
            throw new AuthzUnauthorizedError();
          }
          const result = await token.revoke();
          if (result.status === "failed" || result.status === "unknown") throw new SubjectAccessUnavailableError();
          return true;
        },
        async resolveUserInfo(bearer: string, clientCode: string) {
          const { access, config } = await authenticateToken(bearer, clientCode);
          return await project(clientCode, access, config.subjectClaims);
        },
        async authorizeLocalSession(bearer: string, clientCode: string) {
          const { access, config } = await authenticateToken(bearer, clientCode);
          const claims = config.subjectClaims.filter(
            (claim) =>
              claim === SubjectClaim.SubjectIdentifier ||
              claim === SubjectClaim.ProfileUsername ||
              claim === SubjectClaim.ProfileName,
          );
          const subject = await project(clientCode, access, claims);
          return Buffer.from(
            JSON.stringify({ version: 1, subjectIdentifier: subject.subjectIdentifier, ...subject.profile }),
            "utf8",
          ).toString("base64");
        },
      };
    },
  };
}
export type CustomSsoOperations = ReturnType<typeof createCustomSsoOperationsCore>;

export type CustomSso = ReturnType<CustomSsoOperations["forOperation"]>;
