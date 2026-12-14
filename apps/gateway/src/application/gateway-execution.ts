import { constantTimeEqual, type TimingSafeEqual } from "./constant-time";
import { GatewayError } from "./gateway.error";

export type ScopeBlockReason = "apply_unknown" | "rollback_failed";

export type ScopeBlockState = Readonly<{
  scope: string;
  reason: ScopeBlockReason;
  recoveryToken: string;
}>;

export interface ApplyControls {
  block(reason: ScopeBlockReason): ScopeBlockState;
}

export function createGatewayExecution({
  generateRecoveryToken = () => globalThis.crypto.randomUUID(),
  timingSafeEqual,
}: {
  generateRecoveryToken?: () => string;
  timingSafeEqual?: TimingSafeEqual;
} = {}) {
  let activeWrite: string | null = null;
  const blockedByScope = new Map<string, ScopeBlockState>();

  function assertNoActiveWrite() {
    if (activeWrite !== null) throw new GatewayError("GATEWAY_BUSY", "Another apply is in progress");
  }

  return {
    getBlock(scopeKey: string) {
      return blockedByScope.get(scopeKey);
    },
    assertNoActiveWrite,
    async runApply<T>(
      { scopeKey, recoveryToken }: { scopeKey: string; recoveryToken?: string },
      operation: (controls: ApplyControls) => Promise<T>,
    ): Promise<{ result: T; recovered: boolean }> {
      assertNoActiveWrite();
      const existing = blockedByScope.get(scopeKey);
      if (!existing && recoveryToken !== undefined) {
        throw new GatewayError("GATEWAY_INPUT_INVALID", "recoveryToken is only valid when the target scope is blocked");
      }
      if (existing && (!recoveryToken || !constantTimeEqual(recoveryToken, existing.recoveryToken, timingSafeEqual))) {
        throw new GatewayError(
          "GATEWAY_BLOCKED",
          "Publishing for this scope is blocked until inspected and recovered",
          {
            scope: scopeKey,
            reason: existing.reason,
          },
        );
      }
      activeWrite = scopeKey;
      let blockedInRun = false;
      try {
        const result = await operation({
          block(reason) {
            blockedInRun = true;
            const state = { scope: scopeKey, reason, recoveryToken: generateRecoveryToken() };
            blockedByScope.set(scopeKey, state);
            return state;
          },
        });
        if (existing && !blockedInRun) blockedByScope.delete(scopeKey);
        return { result, recovered: Boolean(existing) && !blockedInRun };
      } finally {
        activeWrite = null;
      }
    },
  };
}
