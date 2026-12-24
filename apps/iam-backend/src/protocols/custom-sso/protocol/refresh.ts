import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import { revokeRefreshOnReplay, rotateAndDeliver } from "@backend/identity/refresh-token-family/delivery";
import {
  type OnlineRefreshSessionPort,
  resolveRotationLifetimes,
} from "@backend/identity/refresh-token-family/online-session";
import { type SessionScope, SessionStorageError } from "@backend/identity/session-kernel/core";
import { SubjectAccessDisabledError, SubjectAccessUnavailableError } from "@backend/identity/subject-access/core";
import { AuthzUnauthorizedError, BadRequestError, CustomError } from "@backend/platform/runtime/errors";
import { isClientSsoRefreshTokenEnabled } from "@iam/contracts-core";
import type { RefreshDefaults } from "../../code-exchange-policy";
import { CustomSsoStateUnavailableError } from "../authorization.error";
import {
  CustomSsoClientAuthError,
  type CustomSsoClientAuthGate,
  CustomSsoClientAuthRateLimitedError,
} from "../client-auth";
import { acquireCustomSsoClient } from "../internal/traffic-gate";
import { randomHandle } from "./continuation";
import type { CustomSsoProtocolStores, CustomSsoRefreshResult } from "./ports";
import { authenticateCustomSsoClientSession } from "./token-authentication";

export type { CustomSsoRefreshResult } from "./ports";

export type CustomSsoRefreshOutcome = "not_attempted" | "consumed" | "missing" | "corrupt" | "unknown";

type RefreshTokenState = CustomSsoProtocolStores["refreshTokens"];
type RefreshFamilyRevocation = Awaited<ReturnType<RefreshTokenState["revokeFamily"]>>["kind"];

export type CustomSsoRefreshEffect =
  | { kind: "none" }
  | { kind: "family_compensated"; status: RefreshFamilyRevocation | "unknown" }
  | { kind: "refresh_delivery_retriable" }
  | { kind: "replay_family_revoked"; status: Awaited<ReturnType<typeof revokeRefreshOnReplay>> };

export function classifyCustomSsoFailure(failure: unknown): string {
  if (
    failure instanceof CustomError ||
    failure instanceof SubjectAccessDisabledError ||
    failure instanceof SubjectAccessUnavailableError
  ) {
    return failure.code;
  }
  if (failure instanceof CustomSsoStateUnavailableError) return `state_${failure.outcome}`;
  return "unavailable";
}

export class CustomSsoRefreshFailure extends Error {
  readonly failureCode: string;

  constructor(
    readonly failure: unknown,
    readonly outcome: CustomSsoRefreshOutcome,
    readonly effect: CustomSsoRefreshEffect,
  ) {
    super("Custom SSO refresh failed", { cause: failure });
    this.failureCode = classifyCustomSsoFailure(failure);
  }
}

export async function executeCustomSsoRefresh<T = CustomSsoRefreshResult>(deps: {
  input: {
    clientCode: string;
    clientSecret: string;
    clientIp: string;
    refreshToken: string;
    invalidParameters?: boolean;
  };
  deliver?: (result: CustomSsoRefreshResult) => Promise<T> | T;
  clientAuth: CustomSsoClientAuthGate;
  clients: ClientSnapshotReader;
  sessions: OnlineRefreshSessionPort & Pick<SessionScope, "authenticateClient">;
  refreshTokens: RefreshTokenState;
  defaults: RefreshDefaults;
}): Promise<T | CustomSsoRefreshResult> {
  const { input, deliver, clientAuth, clients, sessions, refreshTokens, defaults } = deps;
  const { graceWindowMs, failureEffectTimeoutMs } = defaults;
  const { clientCode, clientSecret, clientIp, refreshToken } = input;
  async function deliverAndClear(payload: CustomSsoRefreshResult) {
    const delivered = deliver ? await deliver(payload) : payload;
    await clientAuth.clear(clientCode, clientIp);
    return delivered;
  }

  let outcome: CustomSsoRefreshOutcome = "not_attempted";
  let effect: CustomSsoRefreshEffect = { kind: "none" };
  try {
    await clientAuth.authenticate(clientCode, clientSecret, clientIp);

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
        const status = await revokeRefreshOnReplay(refreshTokens, refreshToken, clientCode, failureEffectTimeoutMs);
        effect = { kind: "replay_family_revoked", status };
        throw new AuthzUnauthorizedError();
      }
    }

    const { family } = inspected;
    const activeObservation = await authenticateCustomSsoClientSession(sessions, {
      userSessionId: family.userSessionId,
      clientSessionId: family.clientSessionId,
      clientId: clientCode,
    });
    const lifetimes = await resolveRotationLifetimes(sessions, activeObservation, {
      ...defaults,
      overrides: config.refreshToken,
    });
    if (!lifetimes) throw new AuthzUnauthorizedError();

    const result: CustomSsoRefreshResult = {
      sid: `cs_${randomHandle()}`,
      ttl: lifetimes.access.remainingSeconds,
      refreshToken: refreshTokens.generateBearer(),
      refreshTtl: lifetimes.refresh.remainingSeconds,
    };

    const rotated = await rotateAndDeliver(
      refreshTokens,
      {
        familyId: family.familyId,
        clientCode,
        clientTtlSeconds: lifetimes.clientTtlSeconds,
        refreshTtlSeconds: result.refreshTtl,
        graceWindowMs,
        oldRefreshToken: refreshToken,
        newRefreshToken: result.refreshToken,
        access: { protocol: "custom_sso", bearer: result.sid, ttlSeconds: result.ttl },
        graceFingerprint: "custom_sso",
        gracePayload: result,
        nextMetadata: {},
      },
      failureEffectTimeoutMs,
      deliverAndClear,
    );
    switch (rotated.kind) {
      case "delivered":
        return rotated.value;
      case "store_failed":
        outcome = rotated.error instanceof CustomSsoStateUnavailableError ? rotated.error.outcome : "unknown";
        throw rotated.error;
      case "replayed":
        outcome = "consumed";
        effect = { kind: "replay_family_revoked", status: rotated.status };
        throw new AuthzUnauthorizedError();
      case "delivery_retriable":
        outcome = "consumed";
        effect = { kind: "refresh_delivery_retriable" };
        throw rotated.error;
      case "delivery_compensated":
        outcome = "consumed";
        effect = { kind: "family_compensated", status: rotated.status };
        throw rotated.error;
      case "invalid":
      case "grace_conflict":
        outcome = "missing";
        throw new AuthzUnauthorizedError();
    }
  } catch (failure) {
    if (failure instanceof CustomSsoClientAuthError || failure instanceof CustomSsoClientAuthRateLimitedError) {
      throw failure;
    }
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
