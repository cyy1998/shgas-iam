import { randomUUID } from "node:crypto";
import type {
  ClientSnapshotReader,
  ClientSnapshotValue,
  createClientSecretAuthenticator,
} from "@backend/identity/client-snapshot";
import type { ClientSessionObservation, RevocationResult, SessionKernel } from "@backend/identity/session-kernel";
import type { SubjectAccessOperation } from "@backend/identity/subject-access";
import { requireSubjectAccessOperation, SubjectAccessDisabledError } from "@backend/identity/subject-access";
import { verifyPkceS256 } from "@backend/platform/runtime/pkce";
import {
  ClientCodeSchema,
  ClientSsoProtocol,
  ClientStatus,
  getClientSsoTokenEndpointAuthMethod,
  isClientSsoPkceRequired,
  matchesRegisteredOidcOrigin,
  OidcClientType,
  OidcTokenEndpointAuthMethod,
  SubjectClaim,
} from "@iam/contracts-core";
import type { OptionalSubjectClaim, SubjectFactsSnapshot } from "@iam/contracts-core/subject-projection";
import { createPermittedClientSubjectProjectionService } from "@iam/contracts-core/subject-projection";
import { z } from "zod";
import type { OidcExchangeEffect } from "./errors";
import { OidcExchangeFailure, OidcProtocolError, OidcStateUnavailableError } from "./errors";
import type { OidcSigningPort } from "./signing";
import type { OidcCodeRecord, OidcStateRedis } from "./state";
import { codeDigest, codeRecordSchema, createOidcState, digest, parseOidcCode, randomHandle } from "./state";
import type { OidcTokenRecord } from "./token-state";
import { createOidcTokenState } from "./token-state";
import type { OidcTokenResponse } from "./wire";

export interface OidcTokenOptions {
  kernel: SessionKernel<SubjectAccessOperation>;
  clients: ClientSnapshotReader;
  credentials: ReturnType<typeof createClientSecretAuthenticator>;
  subjectFacts: { read: (subjectIdentifier: string) => Promise<SubjectFactsSnapshot | null> };
  signing: OidcSigningPort;
  redis: OidcStateRedis;
  namespace: string;
  tokenTtlSeconds: number;
  failureEffectTimeoutMs?: number;
}
export interface OidcTokenInput {
  clientId: string;
  authentication: `${OidcTokenEndpointAuthMethod}`;
  clientSecret?: string;
  code: string;
  grantType: string;
  redirectUri?: string;
  codeVerifier?: string;
  invalidParameters?: boolean;
  origin?: string;
  allowOrigin?: () => void;
}

function invalidGrant() {
  return new OidcProtocolError("invalid_grant", "Authorization grant is invalid");
}
function accept(snapshot: ClientSnapshotValue) {
  if (snapshot.status === ClientStatus.Maintenance)
    throw new OidcProtocolError("temporarily_unavailable", "Client is under maintenance", 503);
  if (
    snapshot.status !== ClientStatus.Enable ||
    !snapshot.ssoEnabled ||
    snapshot.ssoConfig?.protocol !== ClientSsoProtocol.Oidc
  ) {
    throw new OidcProtocolError("unauthorized_client", "Client is not enabled for OIDC");
  }
  return snapshot.ssoConfig;
}
function matches(record: OidcTokenRecord | OidcCodeRecord, observation: ClientSessionObservation) {
  return (
    record.userSessionId === observation.userSession.userSessionId &&
    record.clientSessionId === observation.clientSession.clientSessionId &&
    record.userSessionInstance === observation.userSession.instance &&
    record.clientSessionInstance === observation.clientSession.instance &&
    record.clientId === observation.clientSession.clientId
  );
}

export function createOidcTokens(options: OidcTokenOptions) {
  const ttl = z.number().int().positive().parse(options.tokenTtlSeconds);
  const timeout = z
    .number()
    .int()
    .min(1)
    .max(5000)
    .parse(options.failureEffectTimeoutMs ?? 1000);
  async function bounded<T>(effect: () => Promise<T>, fallback: T): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        effect(),
        new Promise<T>((resolve) => {
          timer = setTimeout(resolve, timeout, fallback);
        }),
      ]);
    } catch {
      return fallback;
    } finally {
      clearTimeout(timer);
    }
  }
  const codes = createOidcState(options.redis, options.namespace);
  const tokens = createOidcTokenState(options.redis, options.namespace);
  const projection = createPermittedClientSubjectProjectionService<SubjectAccessOperation>({
    subjectFacts: options.subjectFacts,
    assertPermission: (operation, subject) => requireSubjectAccessOperation(operation).requirePermission(subject),
  });
  return {
    jwks: options.signing.jwks,
    discovery: (issuer: string) => ({
      token_endpoint: `${issuer}/token`,
      jwks_uri: `${issuer}/jwks`,
      token_endpoint_auth_methods_supported: Object.values(OidcTokenEndpointAuthMethod),
      id_token_signing_alg_values_supported: ["RS256"],
    }),
    forOperation(operation: SubjectAccessOperation, issuer: string) {
      requireSubjectAccessOperation(operation);
      const sessions = options.kernel.forOperation(operation);
      async function permitted(target: { userSessionId: string; clientSessionId: string; clientId: string }) {
        const resolved = await sessions.resolveClientSessionForUse(target);
        if (resolved.status === "corrupt") throw new OidcStateUnavailableError("corrupt");
        if (resolved.status !== "resolved") throw invalidGrant();
        const root = resolved.value.userSession;
        try {
          await operation.acquireForSession({
            principalSessionId: root.userSessionId,
            subjectIdentifier: root.subjectIdentifier,
            subjectContext: root.subjectContext,
          });
        } catch (error) {
          if (error instanceof SubjectAccessDisabledError) throw invalidGrant();
          throw error;
        }
        return resolved.value;
      }
      return {
        async exchange<T>(input: OidcTokenInput, deliver: (result: OidcTokenResponse) => Promise<T> | T): Promise<T> {
          if (!ClientCodeSchema.safeParse(input.clientId).success)
            throw new OidcProtocolError("invalid_client", "Client authentication failed", 401);
          const snapshot = await options.clients.acquire(input.clientId);
          if (snapshot.kind !== "present" || snapshot.value.clientCode !== input.clientId)
            throw new OidcProtocolError("invalid_client", "Client authentication failed", 401);
          // A selected Public OIDC client is the only none exception.
          // Switching away cannot bypass Secret authentication.
          const snapshotConfig = snapshot.value.ssoConfig;
          const publicClient =
            snapshotConfig?.protocol === ClientSsoProtocol.Oidc && snapshotConfig.clientType === OidcClientType.Public;
          if (publicClient && matchesRegisteredOidcOrigin(snapshotConfig.redirectUris, input.origin)) {
            input.allowOrigin?.();
          }
          const requiredMethod =
            snapshotConfig?.protocol === ClientSsoProtocol.Oidc
              ? getClientSsoTokenEndpointAuthMethod(snapshotConfig)
              : OidcTokenEndpointAuthMethod.ClientSecretBasic;
          if (input.authentication !== requiredMethod) {
            throw new OidcProtocolError("invalid_client", "Client authentication method is not allowed", 401);
          }
          if (!publicClient) {
            if (!input.clientSecret) throw new OidcProtocolError("invalid_client", "Client authentication failed", 401);
            const authenticated = await options.credentials.authenticate(input.clientId, input.clientSecret);
            if (!authenticated || authenticated.clientCode !== input.clientId)
              throw new OidcProtocolError("invalid_client", "Client authentication failed", 401);
          }
          const config = accept(snapshot.value);
          if (input.invalidParameters) throw new OidcProtocolError("invalid_request", "Invalid token parameters");
          if (!input.grantType) throw new OidcProtocolError("invalid_request", "grant_type is required");
          if (input.grantType !== "authorization_code")
            throw new OidcProtocolError("unsupported_grant_type", "Only authorization_code is supported");
          if (!input.code) throw new OidcProtocolError("invalid_request", "code is required");
          const identity = parseOidcCode(input.code);
          if (!identity) throw invalidGrant();
          const target = {
            userSessionId: identity.userSessionId,
            clientSessionId: identity.clientSessionId,
            clientId: input.clientId,
          };
          const root = await sessions.observeUserSessionForRevocation(target.userSessionId);
          const located = await sessions.observeClientSessionForRevocation(target);
          if (root.status === "corrupt" || located.status === "corrupt") throw new OidcStateUnavailableError("corrupt");
          if (
            root.status !== "resolved" ||
            located.status !== "resolved" ||
            root.value.target.subjectIdentifier !== located.value.target.subjectIdentifier
          ) {
            throw invalidGrant();
          }
          let taken: Awaited<ReturnType<typeof codes.takeCode>>;
          try {
            taken = await codes.takeCode(input.clientId, identity);
          } catch (failure) {
            throw new OidcExchangeFailure(failure, "unknown", { kind: "none" });
          }
          if (taken.kind === "missing") {
            throw new OidcExchangeFailure(invalidGrant(), "missing", { kind: "none" });
          }
          if (taken.kind === "replayed") {
            const status = await bounded(() => tokens.revokeByDigest(taken.tokenDigest), "unknown");
            throw new OidcExchangeFailure(invalidGrant(), "missing", { kind: "replay_token_revoked", status });
          }

          let originalCodeConfirmed = false;
          let pendingToken: { bearer: string; record: OidcTokenRecord } | undefined;
          try {
            let code: OidcCodeRecord;
            try {
              code = codeRecordSchema.parse(JSON.parse(taken.raw));
            } catch {
              throw new OidcStateUnavailableError("corrupt");
            }
            if (
              codeDigest(code.clientId, code) !== codeDigest(input.clientId, identity) ||
              code.clientId !== input.clientId ||
              code.userSessionInstance !== root.value.target.instance ||
              code.clientSessionInstance !== located.value.target.instance ||
              code.issuedAt > taken.now ||
              code.expiresAt <= taken.now ||
              code.expiresAt <= code.issuedAt
            ) {
              throw invalidGrant();
            }
            originalCodeConfirmed = true;
            if (code.issuer !== issuer) throw invalidGrant();
            if (!input.redirectUri) throw new OidcProtocolError("invalid_request", "redirect_uri is required");
            if (code.codeChallenge !== undefined) {
              if (!input.codeVerifier) throw new OidcProtocolError("invalid_request", "code_verifier is required");
              if (!verifyPkceS256(input.codeVerifier, code.codeChallenge)) throw invalidGrant();
            } else if (input.codeVerifier !== undefined || isClientSsoPkceRequired(config)) {
              throw invalidGrant();
            }
            if (input.redirectUri !== code.redirectUri) throw invalidGrant();
            const observed = await permitted(target);
            if (
              !matches(code, observed) ||
              code.expiresAt > observed.userSession.expiresAt ||
              code.expiresAt > observed.clientSession.expiresAt
            ) {
              throw invalidGrant();
            }
            const lifetime = await sessions.getIssuanceLifetime(observed, ttl);
            if (lifetime.remainingSeconds <= 0) throw invalidGrant();
            const claims: OptionalSubjectClaim[] = [];
            const scopes = new Set(code.scope.split(" "));
            if (scopes.has("profile")) claims.push(SubjectClaim.ProfileUsername, SubjectClaim.ProfileName);
            if (scopes.has("phone")) claims.push(SubjectClaim.ProfilePhone);
            const subject = await projection.resolve(
              {
                subjectIdentifier: observed.userSession.subjectIdentifier,
                clientCode: input.clientId,
                selection: { catalogVersion: 3, optionalClaims: claims },
              },
              operation,
            );
            const idToken = await options.signing.sign({
              sub: subject.subjectIdentifier,
              iss: code.issuer,
              aud: input.clientId,
              iat: Math.floor(lifetime.issuedAt / 1000),
              exp: Math.floor(lifetime.expiresAt / 1000),
              auth_time: Math.floor(observed.userSession.authTime / 1000),
              ...(observed.userSession.amr.length > 0 ? { amr: [...observed.userSession.amr] } : {}),
              ...(code.nonce === undefined ? {} : { nonce: code.nonce }),
              ...(subject.username === undefined ? {} : { preferred_username: subject.username }),
              ...(subject.name === undefined ? {} : { name: subject.name }),
              ...(subject.phone ? { phone_number: subject.phone } : {}),
            });
            const bearer = `oa_${randomHandle()}`;
            const record: OidcTokenRecord = {
              issuer: code.issuer,
              version: 1,
              purpose: "oidc_access",
              id: randomUUID(),
              digest: digest(bearer),
              clientId: input.clientId,
              userSessionId: code.userSessionId,
              clientSessionId: code.clientSessionId,
              userSessionInstance: code.userSessionInstance,
              clientSessionInstance: code.clientSessionInstance,
              scope: code.scope,
              issuedAt: lifetime.issuedAt,
              expiresAt: lifetime.expiresAt,
            };
            pendingToken = { bearer, record };
            await tokens.save(bearer, record);
            await codes.saveCodeTombstone(code, record.digest);
            return await deliver({
              access_token: bearer,
              token_type: "Bearer",
              expires_in: lifetime.remainingSeconds,
              id_token: idToken,
              scope: code.scope,
            });
          } catch (failure) {
            let effect: OidcExchangeEffect = { kind: "none" };
            if (pendingToken) {
              const { bearer, record } = pendingToken;
              const status = await bounded(() => tokens.remove(bearer, record), "unknown");
              effect = { kind: "token_compensated", status };
            }
            if (!publicClient && originalCodeConfirmed && (effect.kind === "none" || effect.status === "unknown")) {
              const revocation = await bounded<RevocationResult>(
                () => sessions.revokeObservedClientSession(located.value),
                {
                  target: located.value.target,
                  status: "unknown",
                },
              );
              effect = { kind: "client_session_revoked", revocation };
            }
            throw new OidcExchangeFailure(failure, "consumed", effect);
          }
        },
        async resolveAccessToken(bearer: string) {
          const record = await tokens.read(bearer);
          if (!record || record.issuer !== issuer) throw invalidGrant();
          const snapshot = await options.clients.acquire(record.clientId);
          if (snapshot.kind !== "present" || snapshot.value.clientCode !== record.clientId) throw invalidGrant();
          const config = accept(snapshot.value);
          const observation = await permitted({
            userSessionId: record.userSessionId,
            clientSessionId: record.clientSessionId,
            clientId: record.clientId,
          });
          if (!matches(record, observation)) throw invalidGrant();
          return { token: Object.freeze({ ...record }), observation, config };
        },
      };
    },
  };
}
export type OidcTokens = ReturnType<typeof createOidcTokens>;
