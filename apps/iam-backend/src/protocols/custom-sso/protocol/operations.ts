import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import type { ClientSessionObservation, RevocationResult, SessionKernel } from "@backend/identity/session-kernel";
import { SessionStorageError } from "@backend/identity/session-kernel";
import type { SubjectAccessOperation } from "@backend/identity/subject-access";
import { requireSubjectAccessOperation, SubjectAccessUnavailableError } from "@backend/identity/subject-access";
import { AuthzUnauthorizedError, BadRequestError } from "@backend/platform/runtime/errors";
import { pickObservabilityContext } from "@backend/platform/runtime/observability";
import type { SubjectClaimName } from "@iam/contracts-core";
import { ClientSsoCallbackType, ClientSsoProtocol, ClientStatus, SubjectClaim } from "@iam/contracts-core";
import type { CustomSsoSubjectProjection } from "@iam/contracts-core/custom-sso-wire";
import { resolveCustomSsoSubjectProjection } from "@iam/contracts-core/custom-sso-wire";
import type { PermittedClientSubjectProjectionService } from "@iam/contracts-core/subject-projection";
import { parseSubjectClaimSelection } from "@iam/contracts-core/subject-projection";
import type { AuditRequestContext } from "@iam/contracts-directory/audit";
import { z } from "zod";
import { InvalidSsoClientError } from "../authorization.error";
import type { CustomSsoAuditPort, CustomSsoLoggerPort } from "../custom-sso.port";
import {
  buildGatewayLoginSuccessAudit,
  buildIndependentLoginSuccessAudit,
  withRequestContext,
} from "../internal/audit";
import { acquireCustomSsoClient } from "../internal/traffic-gate";
import { CustomSsoRequestMismatchError } from "../protocol-validation.error";
import { type CustomSsoCodeRecord, createCustomSsoState, parseBusinessCode, randomHandle } from "./state";
import { type CustomSsoStateRedis, CustomSsoStateUnavailableError } from "./state-redis";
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
  managed?: {
    audit: CustomSsoAuditPort;
    logger: CustomSsoLoggerPort;
  };
  /** Maximum wait for each of the two synchronous failure effects; neither is retried. */
  failureEffectTimeoutMs?: number;
}
export interface CustomSsoExchangeResult {
  sid: string;
  ttl: number;
  subject: CustomSsoSubjectProjection;
}
export interface CustomSsoManagedResult {
  token: string;
  ttl: number;
  redirectUrl: string;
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
export class CustomSsoManagedFailure extends Error {
  constructor(
    readonly failure: unknown,
    readonly consumption: CodeConsumptionOutcome,
    readonly tokenCompensation: CustomSsoExchangeFailure["tokenCompensation"],
  ) {
    super("Custom SSO managed callback failed; authorize again");
  }
}

/** Complete business operation; delivery runs inside the same failure/revocation boundary. */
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
      async function permitted(target: { userSessionId: string; clientSessionId: string; clientId: string }) {
        let resolved: Awaited<ReturnType<typeof sessions.resolveClientSessionForUse>>;
        try {
          resolved = await sessions.resolveClientSessionForUse(target);
        } catch (error) {
          if (error instanceof SessionStorageError) throw new SubjectAccessUnavailableError();
          throw error;
        }
        if (resolved.status === "corrupt") throw new SubjectAccessUnavailableError();
        if (resolved.status !== "resolved") throw new AuthzUnauthorizedError();
        const root = resolved.value.userSession;
        await operation.acquireForSession({
          principalSessionId: root.userSessionId,
          subjectIdentifier: root.subjectIdentifier,
          subjectContext: root.subjectContext,
        });
        return { observation: resolved.value };
      }
      const matches = (
        record: { userSessionInstance: string; clientSessionInstance: string },
        observation: ClientSessionObservation,
      ) =>
        record.userSessionInstance === observation.userSession.instance &&
        record.clientSessionInstance === observation.clientSession.instance;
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
      function trackCodeDelivery(InvalidCodeError: typeof AuthzUnauthorizedError | typeof BadRequestError) {
        let consumption: CodeConsumptionOutcome = "not_attempted";
        let pendingToken: { bearer: string; record: CustomSsoTokenRecord } | undefined;
        const expiredCode = () => new InvalidCodeError("Code 已失效，请重新授权");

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
          async issueToken(access: Awaited<ReturnType<typeof permitted>>, purpose: CustomSsoTokenRecord["purpose"]) {
            const lifetime = await sessions.getIssuanceLifetime(access.observation, tokenTtl);
            if (lifetime.remainingSeconds <= 0) throw new AuthzUnauthorizedError();
            const { userSession, clientSession } = access.observation;
            const record: CustomSsoTokenRecord = {
              version: 1,
              protocol: "custom_sso",
              purpose,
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
      async function authenticateToken(bearer: string, clientCode: string, purpose?: "business" | "managed") {
        const token = await tokens.read(bearer);
        if (!token) throw new AuthzUnauthorizedError();
        if (token.record.clientCode !== clientCode || (purpose !== undefined && token.record.purpose !== purpose)) {
          throw new CustomSsoRequestMismatchError();
        }
        const access = await permitted({
          userSessionId: token.record.userSessionId,
          clientSessionId: token.record.clientSessionId,
          clientId: clientCode,
        });
        if (!matches(token.record, access.observation)) throw new AuthzUnauthorizedError();
        const { ssoConfig: config } = await acquireCustomSsoClient(options.clients, clientCode);
        return { access, config, record: token.record };
      }
      return {
        async completeCallback<T = CustomSsoManagedResult>(
          input: {
            clientCode: string;
            code: string;
            redirectUrl: string;
            requestContext?: AuditRequestContext;
          },
          deliver?: (result: CustomSsoManagedResult) => Promise<T> | T,
        ): Promise<T | CustomSsoManagedResult> {
          const delivery = trackCodeDelivery(AuthzUnauthorizedError);
          try {
            const managed = options.managed;
            const { ssoConfig: config } = await acquireCustomSsoClient(options.clients, input.clientCode);
            if (!managed || config.callbackType !== ClientSsoCallbackType.Managed) throw new InvalidSsoClientError();
            const code = await delivery.readCode(input.clientCode, input.code);
            // Original purpose is immutable: a later configuration edit cannot bypass the business Secret.
            if (
              code.redeemer !== "managed" ||
              code.callbackEndpoint !== `${new URL(code.redirectUrl).origin}/sso/callback` ||
              code.redirectUrl !== input.redirectUrl
            ) {
              throw new CustomSsoRequestMismatchError();
            }
            const access = await permitted({
              userSessionId: code.userSessionId,
              clientSessionId: code.clientSessionId,
              clientId: input.clientCode,
            });
            if (!matches(code, access.observation)) throw new AuthzUnauthorizedError();
            await delivery.consumeCode(code);
            const prepared = await delivery.issueToken(access, "managed");
            try {
              await managed.audit.recordAuditLog(
                withRequestContext(
                  input.requestContext,
                  buildGatewayLoginSuccessAudit(access.observation.userSession.subjectIdentifier, input.clientCode),
                ),
              );
            } catch {
              managed.logger.warn(
                {
                  clientCode: input.clientCode,
                  operation: "gateway_login_audit",
                  outcome: "audit_failed",
                  ...pickObservabilityContext(input.requestContext),
                },
                "custom sso Gateway login audit after-effect failed",
              );
            }
            const result = {
              token: prepared.bearer,
              ttl: prepared.ttl,
              redirectUrl: code.redirectUrl,
              state: code.state,
            };
            return deliver ? await deliver(result) : result;
          } catch (failure) {
            // Q38: no root Cookie gate and no business-exchange revocation of the shared ClientSession.
            throw new CustomSsoManagedFailure(failure, delivery.consumption, await delivery.compensateToken());
          }
        },
        async exchange<T = CustomSsoExchangeResult>(
          input: {
            clientCode: string;
            clientSecret: string;
            code: string;
            redirectUri: unknown;
            invalidParameters?: boolean;
            requestContext?: AuditRequestContext;
          },
          deliver?: (result: CustomSsoExchangeResult) => Promise<T> | T,
        ): Promise<T | CustomSsoExchangeResult> {
          const authenticated = await options.credentials.authenticate(input.clientCode, input.clientSecret);
          if (!authenticated || authenticated.clientCode !== input.clientCode) throw new InvalidSsoClientError();
          const locator = parseBusinessCode(input.code);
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
          const delivery = trackCodeDelivery(BadRequestError);
          try {
            const { ssoConfig: config } = await acquireCustomSsoClient(options.clients, input.clientCode);
            if (input.invalidParameters || !z.url().safeParse(input.redirectUri).success) throw new BadRequestError();
            const code = await delivery.readCode(input.clientCode, input.code);
            if (
              code.redeemer !== "business" ||
              config.callbackType !== ClientSsoCallbackType.Business ||
              code.callbackEndpoint !== new URL(config.callbackEndpoint).href ||
              code.redirectUrl !== input.redirectUri
            ) {
              throw new BadRequestError("Code 用途或交付地址不匹配");
            }
            const access = await permitted(target);
            if (
              !matches(code, access.observation) ||
              access.observation.clientSession.instance !== located.value.target.instance
            ) {
              throw new BadRequestError("Code 原实例已失效");
            }
            await delivery.consumeCode(code);
            const subject = await project(input.clientCode, access, {
              claims: config.subjectClaims,
              includeCustomAttributes: true,
            });
            const prepared = await delivery.issueToken(access, "business");
            const result = { sid: prepared.bearer, ttl: prepared.ttl, subject };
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
          if (!matches(record, resolved.value)) throw new AuthzUnauthorizedError();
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
        async resolvePublicAuthentication(bearer: string, clientCode: string, purpose?: "business" | "managed") {
          const { access, config } = await authenticateToken(bearer, clientCode, purpose);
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
        async authorizeLocalSession(bearer: string, clientCode: string, purpose?: "business" | "managed") {
          const { access, config } = await authenticateToken(bearer, clientCode, purpose);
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
