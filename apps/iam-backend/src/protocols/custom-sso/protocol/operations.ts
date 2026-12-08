import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import type { ClientSessionTarget, RevocationResult, SessionKernel } from "@backend/identity/session-kernel";
import { SessionStorageError } from "@backend/identity/session-kernel";
import type { SubjectAccessOperation } from "@backend/identity/subject-access";
import { requireSubjectAccessOperation, SubjectAccessUnavailableError } from "@backend/identity/subject-access";
import { AuthzUnauthorizedError, BadRequestError } from "@backend/platform/runtime/errors";
import { pickObservabilityContext } from "@backend/platform/runtime/observability";
import { verifyPkceS256 } from "@backend/platform/runtime/pkce";
import type { SubjectClaimName } from "@iam/contracts-core";
import { ClientSsoProtocol, ClientStatus, SubjectClaim } from "@iam/contracts-core";
import type { CustomSsoSubjectProjection } from "@iam/contracts-core/custom-sso-wire";
import { resolveCustomSsoSubjectProjection } from "@iam/contracts-core/custom-sso-wire";
import type { PermittedClientSubjectProjectionService } from "@iam/contracts-core/subject-projection";
import { parseSubjectClaimSelection } from "@iam/contracts-core/subject-projection";
import type { AuditRequestContext } from "@iam/contracts-directory/audit";
import { z } from "zod";
import { InvalidSsoClientError } from "../authorization.error";
import type { CustomSsoAuditPort, CustomSsoLoggerPort } from "../custom-sso.port";
import { buildIndependentLoginSuccessAudit, withRequestContext } from "../internal/audit";
import { acquireCustomSsoClient } from "../internal/traffic-gate";
import { type CustomSsoCodeRecord, createCustomSsoState, parseAuthorizationCode, randomHandle } from "./state";
import { type CustomSsoStateRedis, CustomSsoStateUnavailableError } from "./state-redis";
import {
  authenticateCustomSsoToken,
  matchesSessionInstances,
  resolvePermittedClientSession,
} from "./token-authentication";
import type { CustomSsoTokenRecord } from "./token-state";
import { createCustomSsoTokenState } from "./token-state";

export interface CustomSsoOperationsOptions {
  kernel: SessionKernel<SubjectAccessOperation>;
  clients: ClientSnapshotReader;
  credentials: {
    authenticate: (clientCode: string, secret: string) => Promise<{ clientCode: string } | null>;
  };
  projection: PermittedClientSubjectProjectionService<SubjectAccessOperation>;
  redis: CustomSsoStateRedis;
  namespace: string;
  tokenTtlSeconds: number;
  business?: { audit: CustomSsoAuditPort; logger: CustomSsoLoggerPort };
  /** Maximum wait for each of the two synchronous failure effects; neither is retried. */
  failureEffectTimeoutMs?: number;
}
export interface CustomSsoExchangeResult {
  sid: string;
  ttl: number;
  subject: CustomSsoSubjectProjection;
  state?: string;
}
export type CodeConsumptionOutcome = "not_attempted" | "consumed" | "missing" | "changed" | "corrupt" | "unknown";
export class CustomSsoExchangeFailure extends Error {
  constructor(
    readonly failure: unknown,
    readonly consumption: CodeConsumptionOutcome,
    readonly revocation: RevocationResult,
    readonly tokenCompensation: "not_attempted" | "removed" | "missing" | "replaced" | "unknown",
  ) {
    super("Custom SSO exchange failed; authorize again");
  }
}
/** Complete the exchange; delivery runs inside the same failure/revocation boundary. */
export function createCustomSsoOperations(options: CustomSsoOperationsOptions) {
  const tokenTtl = z.number().int().positive().parse(options.tokenTtlSeconds);
  const failureTimeout = z
    .number()
    .int()
    .min(1)
    .max(5000)
    .parse(options.failureEffectTimeoutMs ?? 1000);
  async function bounded<T>(effect: Promise<T>, unknown: T): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        effect,
        new Promise<T>((resolve) => {
          timer = setTimeout(resolve, failureTimeout, unknown);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  const codes = createCustomSsoState(options.redis, options.namespace);
  const tokens = createCustomSsoTokenState(options.redis, options.namespace);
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
      function trackCodeDelivery() {
        let consumption: CodeConsumptionOutcome = "not_attempted";
        let pendingToken: { bearer: string; record: CustomSsoTokenRecord } | undefined;
        const expiredCode = () => new BadRequestError("Code 已失效，请重新授权");

        return {
          get consumption() {
            return consumption;
          },
          async readCode(clientCode: string, value: string) {
            let code: CustomSsoCodeRecord | null;
            try {
              code = await codes.readCode(clientCode, value);
            } catch (error) {
              consumption = error instanceof CustomSsoStateUnavailableError ? error.outcome : "unknown";
              throw error;
            }
            if (!code) {
              consumption = "missing";
              throw expiredCode();
            }
            return code;
          },
          async consumeCode(code: CustomSsoCodeRecord) {
            consumption = "unknown";
            consumption = await codes.consumeCode(code);
            if (consumption !== "consumed") throw expiredCode();
          },
          async issueToken(access: Awaited<ReturnType<typeof permitted>>) {
            const lifetime = await sessions.getIssuanceLifetime(access.observation, tokenTtl);
            if (lifetime.remainingSeconds <= 0) throw new AuthzUnauthorizedError();
            const { userSession, clientSession } = access.observation;
            const record: CustomSsoTokenRecord = {
              version: 2,
              protocol: "custom_sso",
              tokenId: randomUUID(),
              clientCode: clientSession.clientId,
              userSessionId: userSession.userSessionId,
              clientSessionId: clientSession.clientSessionId,
              userSessionInstance: userSession.instance,
              clientSessionInstance: clientSession.instance,
              issuedAt: lifetime.issuedAt,
              expiresAt: lifetime.expiresAt,
            };
            const bearer = `cs_${randomHandle()}`;
            pendingToken = { bearer, record };
            await tokens.save(bearer, record);
            return { bearer, ttl: lifetime.remainingSeconds };
          },
          async compensateToken(): Promise<CustomSsoExchangeFailure["tokenCompensation"]> {
            if (!pendingToken) return "not_attempted";
            try {
              return await bounded(tokens.remove(pendingToken.bearer, pendingToken.record), "unknown");
            } catch {
              return "unknown";
            }
          },
        };
      }
      return {
        async exchange<T = CustomSsoExchangeResult>(
          input: {
            clientCode: string;
            clientSecret: string;
            code: string;
            redirectUri: unknown;
            codeVerifier?: string;
            invalidParameters?: boolean;
            requestContext?: AuditRequestContext;
          },
          deliver?: (result: CustomSsoExchangeResult) => Promise<T> | T,
        ): Promise<T | CustomSsoExchangeResult> {
          const authenticated = await options.credentials.authenticate(input.clientCode, input.clientSecret);
          if (!authenticated || authenticated.clientCode !== input.clientCode) throw new InvalidSsoClientError();
          const locator = parseAuthorizationCode(input.code);
          if (!locator) throw new BadRequestError("非法 Code");
          const target = {
            userSessionId: locator.userSessionId,
            clientSessionId: locator.clientSessionId,
            clientId: input.clientCode,
          };
          let located: Awaited<ReturnType<typeof sessions.observeClientSessionForRevocation>>;
          try {
            located = await sessions.observeClientSessionForRevocation(target);
          } catch (error) {
            if (error instanceof SessionStorageError) throw new SubjectAccessUnavailableError();
            throw error;
          }
          if (located.status !== "resolved") {
            if (located.status === "corrupt") throw new SubjectAccessUnavailableError();
            throw new BadRequestError("非法 Code 归属");
          }
          const delivery = trackCodeDelivery();
          try {
            const { ssoConfig: config } = await acquireCustomSsoClient(options.clients, input.clientCode);
            if (input.invalidParameters || !z.url().safeParse(input.redirectUri).success) throw new BadRequestError();
            const code = await delivery.readCode(input.clientCode, input.code);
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
            if (
              !matchesSessionInstances(code, access.observation) ||
              access.observation.clientSession.instance !== located.value.target.instance
            ) {
              throw new BadRequestError("Code 原实例已失效");
            }
            await delivery.consumeCode(code);
            const subject = await project(input.clientCode, access, {
              claims: config.subjectClaims,
              includeCustomAttributes: true,
            });
            const prepared = await delivery.issueToken(access);
            const result = {
              sid: prepared.bearer,
              ttl: prepared.ttl,
              subject,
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
            return deliver ? await deliver(result) : result;
          } catch (failure) {
            // One exact attempt is the request budget. No background work or signing replay.
            const revocation = await bounded<RevocationResult>(sessions.revokeObservedClientSession(located.value), {
              target: located.value.target,
              status: "unknown",
            });
            const compensation = await delivery.compensateToken();
            throw new CustomSsoExchangeFailure(failure, delivery.consumption, revocation, compensation);
          }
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
