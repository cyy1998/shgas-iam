import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import {
  type OnlineRefreshIssuanceLifetime,
  resolveOnlineRefreshLifetimes,
} from "@backend/identity/refresh-token-family";
import type { ClientSessionTarget, RevocationResult, SessionKernel } from "@backend/identity/session-kernel";
import { SessionStorageError } from "@backend/identity/session-kernel";
import type { SubjectAccessOperation } from "@backend/identity/subject-access";
import { requireSubjectAccessOperation, SubjectAccessUnavailableError } from "@backend/identity/subject-access";
import type { AuditLogWriter } from "@backend/platform/db/audit";
import { AuthzUnauthorizedError, BadRequestError } from "@backend/platform/runtime/errors";
import { pickObservabilityContext } from "@backend/platform/runtime/observability";
import { verifyPkceS256 } from "@backend/platform/runtime/pkce";
import type { SubjectClaimName } from "@iam/contracts-core";
import { ClientSsoProtocol, ClientStatus, isClientSsoRefreshTokenEnabled, SubjectClaim } from "@iam/contracts-core";
import type { CustomSsoSubjectProjection } from "@iam/contracts-core/custom-sso-wire";
import { resolveCustomSsoSubjectProjection } from "@iam/contracts-core/custom-sso-wire";
import type { PermittedClientSubjectProjectionService } from "@iam/contracts-core/subject-projection";
import { parseSubjectClaimSelection } from "@iam/contracts-core/subject-projection";
import type { AuditRequestContext } from "@iam/contracts-directory/audit";
import { z } from "zod";
import {
  CustomSsoClientAuthError,
  CustomSsoClientAuthRateLimitedError,
  type CustomSsoClientAuthRateLimitOptions,
  createCustomSsoClientAuthGate,
  createCustomSsoClientAuthRateLimiter,
} from "../client-auth-rate-limit";
import { buildIndependentLoginSuccessAudit, withRequestContext } from "../internal/audit";
import { acquireCustomSsoClient } from "../internal/traffic-gate";
import {
  buildCustomSsoAccessTokenRecord,
  type CustomSsoRefreshEffect,
  CustomSsoRefreshFailure,
  type CustomSsoRefreshOutcome,
  type CustomSsoRefreshResult,
  classifyCustomSsoFailure,
  executeCustomSsoRefresh,
} from "./refresh";
import { createCustomSsoRefreshTokenState } from "./refresh-token-state";
import {
  type CustomSsoCodeRecord,
  codeDigest,
  codeRecordSchema,
  createCustomSsoState,
  parseAuthorizationCode,
  randomHandle,
} from "./state";
import { type CustomSsoStateRedis, CustomSsoStateUnavailableError } from "./state-redis";
import {
  authenticateCustomSsoToken,
  matchesSessionInstances,
  resolvePermittedClientSession,
} from "./token-authentication";
import type { CustomSsoTokenRecord } from "./token-state";
import { createCustomSsoTokenState, tokenDigest } from "./token-state";

export interface CustomSsoOperationsOptions {
  kernel: SessionKernel<SubjectAccessOperation>;
  clients: ClientSnapshotReader;
  credentials: {
    authenticate: (clientCode: string, secret: string) => Promise<{ clientCode: string } | null>;
  };
  clientAuthRateLimit?: CustomSsoClientAuthRateLimitOptions;
  projection: PermittedClientSubjectProjectionService<SubjectAccessOperation>;
  redis: CustomSsoStateRedis;
  namespace: string;
  tokenTtlSeconds: number;
  refreshAccessTokenTtlSeconds?: number;
  refreshTokenTtlSeconds?: number;
  refreshTokenGraceWindowMs?: number;
  business?: {
    audit: AuditLogWriter;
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

export function createCustomSsoOperations(options: CustomSsoOperationsOptions) {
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
  const codes = createCustomSsoState(options.redis, options.namespace);
  const clientAuth = createCustomSsoClientAuthGate({
    credentials: options.credentials,
    rateLimiter: createCustomSsoClientAuthRateLimiter({
      redis: options.redis,
      namespace: options.namespace,
      ...options.clientAuthRateLimit,
    }),
  });
  const tokens = createCustomSsoTokenState(options.redis, options.namespace);
  const refreshTokens = createCustomSsoRefreshTokenState(options.redis, options.namespace, {
    accessTokenKeyPrefix: tokens.keyPrefix,
    graceWindowMs,
  });
  return {
    forOperation(operation: SubjectAccessOperation) {
      requireSubjectAccessOperation(operation);
      const sessions = options.kernel.forOperation(operation);
      const permitted = (target: ClientSessionTarget) => resolvePermittedClientSession(sessions, operation, target);
      const authenticateToken = (bearer: string, clientCode: string) =>
        authenticateCustomSsoToken({
          tokens,
          sessions,
          operation,
          clients: options.clients,
          bearer,
          clientCode,
        });
      async function project(
        clientCode: string,
        access: Awaited<ReturnType<typeof permitted>>,
        delivery: { claims: readonly SubjectClaimName[]; includeCustomAttributes: boolean },
      ) {
        return await resolveCustomSsoSubjectProjection(
          { resolve: (input) => options.projection.resolve(input, operation) },
          {
            subjectIdentifier: access.observation.userSession.subjectIdentifier,
            clientCode,
            selection: parseSubjectClaimSelection({ catalogVersion: 3, claims: [...delivery.claims] }),
            includeCustomAttributes: delivery.includeCustomAttributes,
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
          let root: Awaited<ReturnType<typeof sessions.observeUserSessionForRevocation>>;
          let located: Awaited<ReturnType<typeof sessions.observeClientSessionForRevocation>>;
          try {
            root = await sessions.observeUserSessionForRevocation(target.userSessionId);
            located = await sessions.observeClientSessionForRevocation(target);
          } catch (failure) {
            throw new CustomSsoExchangeFailure(
              failure instanceof SessionStorageError ? new SubjectAccessUnavailableError() : failure,
              "not_attempted",
              { kind: "none" },
            );
          }
          if (root.status === "corrupt" || located.status === "corrupt")
            throw new CustomSsoExchangeFailure(new SubjectAccessUnavailableError(), "not_attempted", { kind: "none" });
          if (
            root.status !== "resolved" ||
            located.status !== "resolved" ||
            root.value.target.subjectIdentifier !== located.value.target.subjectIdentifier
          ) {
            throw new CustomSsoExchangeFailure(new BadRequestError("非法 Code 归属"), "not_attempted", {
              kind: "none",
            });
          }
          let taken: Awaited<ReturnType<typeof codes.takeCode>>;
          try {
            taken = await codes.takeCode(input.clientCode, locator);
          } catch (failure) {
            const consumption = failure instanceof CustomSsoStateUnavailableError ? failure.outcome : "unknown";
            throw new CustomSsoExchangeFailure(failure, consumption, { kind: "none" });
          }
          if (taken.kind === "missing") {
            throw new CustomSsoExchangeFailure(new BadRequestError("Code 已失效，请重新授权"), "missing", {
              kind: "none",
            });
          }
          if (taken.kind === "replayed") {
            const { tokenDigest: digest, refreshFamilyId } = taken;
            const [accessStatus, family] = await Promise.all([
              bounded(() => tokens.revokeByDigest(digest), "unknown"),
              refreshFamilyId === undefined
                ? undefined
                : bounded(() => refreshTokens.revokeFamily(refreshFamilyId), "unknown"),
            ]);
            const status =
              family === "unknown" || accessStatus === "unknown"
                ? "unknown"
                : family?.kind === "revoked" && family.revokedCurrentAccess
                  ? "removed"
                  : accessStatus;
            throw new CustomSsoExchangeFailure(new BadRequestError("Code 已失效，请重新授权"), "missing", {
              kind: "replay_token_revoked",
              status,
            });
          }

          let code: CustomSsoCodeRecord;
          try {
            code = codeRecordSchema.parse(JSON.parse(taken.raw));
          } catch {
            throw new CustomSsoExchangeFailure(new CustomSsoStateUnavailableError("corrupt"), "corrupt", {
              kind: "none",
            });
          }

          let pendingToken: { bearer: string; record: CustomSsoTokenRecord } | undefined;
          let pendingFamily: { familyId: string; refreshToken: string } | undefined;
          try {
            if (
              code.clientCode !== input.clientCode ||
              codeDigest(code.clientCode, code) !== codeDigest(input.clientCode, locator) ||
              code.userSessionInstance !== root.value.target.instance ||
              code.clientSessionInstance !== located.value.target.instance ||
              code.issuedAt > taken.now ||
              code.expiresAt <= taken.now ||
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
            const access = await permitted(target);
            const { userSession, clientSession } = access.observation;
            if (
              !matchesSessionInstances(code, access.observation) ||
              code.expiresAt > userSession.expiresAt ||
              code.expiresAt > clientSession.expiresAt
            ) {
              throw new BadRequestError("Code 原实例已失效");
            }
            const subject = await project(input.clientCode, access, {
              claims: config.subjectClaims,
              includeCustomAttributes: true,
            });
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
            const record = buildCustomSsoAccessTokenRecord(access.observation, accessLifetime);
            pendingToken = { bearer, record };
            await tokens.save(bearer, record);
            const digest = tokenDigest(bearer);
            let refreshFields: Pick<CustomSsoExchangeResult, "refreshToken" | "refreshTtl"> = {};
            if (refreshLifetime) {
              const familyId = randomUUID();
              const refreshToken = refreshTokens.generateBearer();
              pendingFamily = { familyId, refreshToken };
              const issued = await refreshTokens.issueFamily({
                ...pendingFamily,
                clientId: record.clientCode,
                userSessionId: record.userSessionId,
                clientSessionId: record.clientSessionId,
                userSessionInstance: record.userSessionInstance,
                clientSessionInstance: record.clientSessionInstance,
                currentAccessDigest: digest,
                metadata: {},
                expiresAt: refreshLifetime.expiresAt,
                replayRetentionExpiresAt: access.observation.userSession.expiresAt,
              });
              if (issued.kind === "expired") throw new AuthzUnauthorizedError();
              refreshFields = { refreshToken, refreshTtl: refreshLifetime.remainingSeconds };
            }
            await codes.saveCodeTombstone(code, digest, pendingFamily?.familyId);
            const result = {
              sid: bearer,
              ttl: accessLifetime.remainingSeconds,
              subject,
              ...refreshFields,
              ...(code.state === undefined ? {} : { state: code.state }),
            };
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
          } catch (failure) {
            let effect: CustomSsoExchangeEffect = { kind: "none" };
            if (pendingToken) {
              const { bearer, record } = pendingToken;
              const family = pendingFamily;
              const [status, familyStatus] = await Promise.all([
                bounded(() => tokens.remove(bearer, record), "unknown"),
                family
                  ? bounded(() => refreshTokens.compensateIssuedFamily(family.familyId, family.refreshToken), "unknown")
                  : undefined,
              ]);
              if (status === "unknown" || familyStatus === "unknown") {
                const revocation = await bounded<RevocationResult>(
                  () => sessions.revokeObservedClientSession(located.value),
                  { target: located.value.target, status: "unknown" },
                );
                effect = { kind: "client_session_revoked", revocation };
              } else {
                effect = { kind: "token_compensated", status };
              }
            }
            throw new CustomSsoExchangeFailure(failure, "consumed", effect);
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
          const token = await tokens.read(bearer);
          if (!token) return false;
          const record = token.record;
          const resolved = await sessions.resolveClientSessionForUse({
            userSessionId: record.userSessionId,
            clientSessionId: record.clientSessionId,
            clientId: record.clientCode,
          });
          if (resolved.status === "corrupt") throw new SubjectAccessUnavailableError();
          if (resolved.status !== "resolved") return false;
          if (!matchesSessionInstances(record, resolved.value)) throw new AuthzUnauthorizedError();
          const client = await options.clients.acquire(record.clientCode);
          if (
            client.kind !== "present" ||
            client.value.clientCode !== record.clientCode ||
            client.value.status === ClientStatus.Disable ||
            !client.value.ssoEnabled ||
            client.value.ssoConfig?.protocol !== ClientSsoProtocol.CustomSso
          ) {
            throw new AuthzUnauthorizedError();
          }
          // Logout observes the original relationship without asking Subject Access permission.
          const root = await sessions.resolveUserSessionById(record.userSessionId);
          if (root.status === "corrupt") throw new SubjectAccessUnavailableError();
          if (root.status !== "resolved") return false;
          if (root.value.userSession.instance !== record.userSessionInstance) throw new AuthzUnauthorizedError();
          const result = await sessions.revokeObservedUserSession(root.value);
          if (result.status === "failed" || result.status === "unknown") throw new SubjectAccessUnavailableError();
          return true;
        },
        async resolvePublicAuthentication(bearer: string, clientCode: string) {
          const { access, config } = await authenticateToken(bearer, clientCode);
          return {
            authenticationContext: {
              subjectIdentifier: access.observation.userSession.subjectIdentifier,
              authenticatedClientCode: clientCode,
            },
            subjectDeliveryCapability: Object.freeze({
              resolveUserInfo: () =>
                project(clientCode, access, { claims: config.subjectClaims, includeCustomAttributes: true }),
            }),
          };
        },
        async authorizeLocalSession(bearer: string, clientCode: string) {
          const { access, config } = await authenticateToken(bearer, clientCode);
          const subject = await project(clientCode, access, {
            claims: config.subjectClaims.filter(
              (claim) =>
                claim === SubjectClaim.SubjectIdentifier ||
                claim === SubjectClaim.ProfileUsername ||
                claim === SubjectClaim.ProfileName,
            ),
            includeCustomAttributes: false,
          });
          return Buffer.from(
            JSON.stringify({ version: 1, subjectIdentifier: subject.subjectIdentifier, ...subject.profile }),
            "utf8",
          ).toString("base64");
        },
      };
    },
  };
}
export type CustomSsoOperations = ReturnType<typeof createCustomSsoOperations>;

export type CustomSso = ReturnType<CustomSsoOperations["forOperation"]>;
