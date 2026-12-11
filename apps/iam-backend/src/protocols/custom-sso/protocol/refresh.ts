import { randomUUID } from "node:crypto";
import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import {
  matchesRefreshFamilySession,
  type OnlineRefreshSessionPort,
  renewOnlineRefreshSession,
  resolveOnlineRefreshLifetimes,
} from "@backend/identity/refresh-token-family";
import type {
  ClientSessionObservation,
  ClientSessionTarget,
  RevocationResult,
  SessionKernel,
} from "@backend/identity/session-kernel";
import { SessionStorageError } from "@backend/identity/session-kernel";
import { SubjectAccessUnavailableError } from "@backend/identity/subject-access";
import { AuthzUnauthorizedError, BadRequestError } from "@backend/platform/runtime/errors";
import { isClientSsoRefreshTokenEnabled } from "@iam/contracts-core";
import { InvalidSsoClientError } from "../authorization.error";
import { acquireCustomSsoClient } from "../internal/traffic-gate";
import type { createCustomSsoRefreshTokenState } from "./refresh-token-state";
import { randomHandle } from "./state";
import { CustomSsoStateUnavailableError } from "./state-redis";
import type { CustomSsoTokenRecord } from "./token-state";
import { tokenDigest } from "./token-state";

export interface CustomSsoRefreshResult {
  sid: string;
  ttl: number;
  refreshToken: string;
  refreshTtl: number;
}

export type CustomSsoRefreshOutcome = "not_attempted" | "consumed" | "missing" | "corrupt" | "unknown";

type RefreshTokenState = ReturnType<typeof createCustomSsoRefreshTokenState>;
type RefreshFamilyRevocation = Awaited<ReturnType<RefreshTokenState["revokeFamily"]>>["kind"];

export type CustomSsoRefreshEffect =
  | { kind: "none" }
  | { kind: "family_compensated"; status: RefreshFamilyRevocation }
  | {
      kind: "replay_family_revoked";
      status: Awaited<ReturnType<RefreshTokenState["revokeOnReplay"]>>["kind"] | "unknown";
    }
  | { kind: "client_session_revoked"; revocation: RevocationResult };

export class CustomSsoRefreshFailure extends Error {
  constructor(
    readonly failure: unknown,
    readonly outcome: CustomSsoRefreshOutcome,
    readonly effect: CustomSsoRefreshEffect,
  ) {
    super("Custom SSO refresh failed", { cause: failure });
  }
}

export function buildCustomSsoAccessTokenRecord(
  { userSession, clientSession }: ClientSessionObservation,
  { issuedAt, expiresAt }: { issuedAt: number; expiresAt: number },
): CustomSsoTokenRecord {
  return {
    version: 2,
    protocol: "custom_sso",
    tokenId: randomUUID(),
    clientCode: clientSession.clientId,
    userSessionId: userSession.userSessionId,
    clientSessionId: clientSession.clientSessionId,
    userSessionInstance: userSession.instance,
    clientSessionInstance: clientSession.instance,
    issuedAt,
    expiresAt,
  };
}

export async function executeCustomSsoRefresh<T = CustomSsoRefreshResult>(deps: {
  input: {
    clientCode: string;
    clientSecret: string;
    refreshToken: string;
    invalidParameters?: boolean;
  };
  deliver?: (result: CustomSsoRefreshResult) => Promise<T> | T;
  credentials: {
    authenticate: (clientCode: string, secret: string) => Promise<{ clientCode: string } | null>;
  };
  clients: ClientSnapshotReader;
  sessions: OnlineRefreshSessionPort &
    Pick<ReturnType<SessionKernel<never>["forOperation"]>, "revokeObservedClientSession">;
  refreshTokens: RefreshTokenState;
  defaults: { accessTtlSeconds: number; refreshTtlSeconds: number; graceWindowMs: number };
  bounded: <V, const F = V>(effect: () => Promise<V>, fallback: F) => Promise<V | F>;
  permitted: (target: ClientSessionTarget) => Promise<{ observation: ClientSessionObservation }>;
}): Promise<T | CustomSsoRefreshResult> {
  const { input, deliver, credentials, clients, sessions, refreshTokens, defaults, bounded, permitted } = deps;
  const { clientCode, clientSecret, refreshToken } = input;
  let outcome: CustomSsoRefreshOutcome = "not_attempted";
  let effect: CustomSsoRefreshEffect = { kind: "none" };
  try {
    const authenticated = await credentials.authenticate(clientCode, clientSecret);
    if (!authenticated || authenticated.clientCode !== clientCode) throw new InvalidSsoClientError();

    const { ssoConfig: config } = await acquireCustomSsoClient(clients, clientCode);
    if (!isClientSsoRefreshTokenEnabled(config)) throw new BadRequestError("应用未启用 Refresh Token");
    if (input.invalidParameters || !refreshToken) throw new BadRequestError("非法刷新参数");

    const inspected = await refreshTokens.inspect(refreshToken, clientCode);
    switch (inspected.kind) {
      case "missing":
      case "expired":
      case "mismatch":
      case "family_revoked":
        outcome = "missing";
        throw new AuthzUnauthorizedError();
      case "replayed": {
        outcome = "consumed";
        const replay = await bounded(() => refreshTokens.revokeOnReplay(refreshToken, clientCode), "unknown");
        effect = { kind: "replay_family_revoked", status: replay === "unknown" ? replay : replay.kind };
        throw new AuthzUnauthorizedError();
      }
    }

    const { family } = inspected;
    const access = await permitted({
      userSessionId: family.userSessionId,
      clientSessionId: family.clientSessionId,
      clientId: clientCode,
    });
    if (!matchesRefreshFamilySession(family, access.observation)) throw new AuthzUnauthorizedError();
    const renewed = await renewOnlineRefreshSession(sessions, access.observation, inspected.kind);
    if (renewed.kind === "corrupt") throw new SubjectAccessUnavailableError();
    if (renewed.kind !== "ready") throw new AuthzUnauthorizedError();
    const activeObservation = renewed.observation;

    const lifetimes = await resolveOnlineRefreshLifetimes(sessions, activeObservation, {
      accessTtlSeconds: config.refreshToken?.accessTokenTtlSeconds ?? defaults.accessTtlSeconds,
      refreshTtlSeconds: config.refreshToken?.ttlSeconds ?? defaults.refreshTtlSeconds,
    });
    if (!lifetimes) throw new AuthzUnauthorizedError();

    const result: CustomSsoRefreshResult = {
      sid: `cs_${randomHandle()}`,
      ttl: lifetimes.access.remainingSeconds,
      refreshToken: refreshTokens.generateBearer(),
      refreshTtl: lifetimes.refresh.remainingSeconds,
    };
    const record = buildCustomSsoAccessTokenRecord(activeObservation, lifetimes.access);
    let rotated: Awaited<ReturnType<typeof refreshTokens.rotateOrClaimGrace>>;
    try {
      rotated = await refreshTokens.rotateOrClaimGrace({
        familyId: family.familyId,
        clientId: clientCode,
        userSessionInstance: record.userSessionInstance,
        clientSessionInstance: record.clientSessionInstance,
        oldRefreshToken: refreshToken,
        newRefreshToken: result.refreshToken,
        newAccessTokenDigest: tokenDigest(result.sid),
        newAccessTokenValue: JSON.stringify(record),
        newAccessExpiresAt: lifetimes.access.expiresAt,
        newRefreshExpiresAt: lifetimes.refresh.expiresAt,
        graceFingerprint: "custom_sso",
        gracePayload: result,
        nextMetadata: {},
      });
    } catch (failure) {
      outcome = failure instanceof CustomSsoStateUnavailableError ? failure.outcome : "unknown";
      throw failure;
    }
    switch (rotated.kind) {
      case "grace_hit":
        outcome = "consumed";
        return deliver ? await deliver(rotated.payload) : rotated.payload;
      case "replayed":
        outcome = "consumed";
        effect = { kind: "replay_family_revoked", status: "revoked" };
        throw new AuthzUnauthorizedError();
      case "rotated":
        outcome = "consumed";
        break;
      default:
        outcome = "missing";
        throw new AuthzUnauthorizedError();
    }

    try {
      return deliver ? await deliver(result) : result;
    } catch (failure) {
      if (defaults.graceWindowMs === 0) {
        const compensated = await bounded(() => refreshTokens.revokeFamily(family.familyId), "unknown");
        if (compensated === "unknown") {
          const { clientSession } = activeObservation;
          const revocation = await bounded<RevocationResult>(
            () => sessions.revokeObservedClientSession(activeObservation),
            {
              status: "unknown",
              target: {
                kind: "clientSession",
                id: clientSession.clientSessionId,
                instance: clientSession.instance,
                userSessionId: clientSession.userSessionId,
                clientId: clientSession.clientId,
                subjectIdentifier: clientSession.subjectIdentifier,
              },
            },
          );
          effect = { kind: "client_session_revoked", revocation };
        } else {
          effect = { kind: "family_compensated", status: compensated.kind };
        }
      }
      throw failure;
    }
  } catch (failure) {
    if (failure instanceof InvalidSsoClientError) throw failure;
    if (
      failure instanceof CustomSsoStateUnavailableError &&
      failure.outcome === "corrupt" &&
      outcome === "not_attempted"
    ) {
      outcome = "corrupt";
    }
    throw new CustomSsoRefreshFailure(
      failure instanceof SessionStorageError ? new SubjectAccessUnavailableError() : failure,
      outcome,
      effect,
    );
  }
}
