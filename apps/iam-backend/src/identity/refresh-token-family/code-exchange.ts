import type { Database, SqlSession } from "@backend/platform/db";
import {
  type CodeKey,
  type CodeRow,
  exchangeAuthorizationCode,
  revokeCodeCredentials,
  saveAccessToken,
} from "../session-kernel/postgres";
import type { AccessGrant } from "../session-kernel/postgres/access-tokens";
import { lockClient } from "../session-kernel/postgres/sessions";
import { issueLockedFamily } from "./postgres-store";

type Grant = {
  access: AccessGrant;
  refresh?: { refreshToken: string; ttlSeconds: number; metadata: Record<string, unknown> };
};

class ProtocolFailure extends Error {
  constructor(cause: unknown) {
    super("Authorization code exchange rejected", { cause });
  }
}

async function protocolCall<T>(call: () => Promise<T>) {
  try {
    return await call();
  } catch (cause) {
    throw new ProtocolFailure(cause);
  }
}

type Compensation = {
  status: "removed" | "missing" | "unknown";
  familyStatus?: "removed" | "revoked" | "family_revoked" | "unknown";
};

export function createCodeExchange(db: Database, unavailable: (cause: unknown) => Error) {
  return async function exchange<T>(
    key: CodeKey,
    prepare: (tx: SqlSession, code: CodeRow) => Promise<Grant & { deliver: () => Promise<T> }>,
    invalid: () => Error,
    afterCommit?: () => Promise<void>,
  ) {
    let rollback: Compensation | undefined;
    const result = await exchangeAuthorizationCode(db, key, async (tx, code) => {
      const { access, refresh, deliver } = await protocolCall(() => prepare(tx, code));
      const { clientCode, userSessionId, clientSessionId, protocol } = code;
      const binding = { clientCode, userSessionId, clientSessionId };
      if (!(await lockClient(tx, binding, "share"))) throw new ProtocolFailure(invalid());
      const family = refresh ? await issueLockedFamily(tx, { ...binding, protocol, ...refresh }) : undefined;
      const { tokenDigest } = await saveAccessToken(tx, { ...binding, ...access, refreshFamilyId: family?.familyId });
      rollback = { status: "removed", familyStatus: family ? "removed" : undefined };
      return {
        issuedTokenDigest: tokenDigest,
        issuedRefreshFamilyId: family?.familyId,
        value: await protocolCall(deliver),
      };
    }).catch((cause: unknown) => {
      // An outer transaction failure cannot confirm consumption or compensation.
      throw unavailable(cause);
    });
    if (result.kind === "failed") {
      const error = result.error instanceof ProtocolFailure ? result.error.cause : unavailable(result.error);
      return { kind: "failed", error, compensation: rollback } as const;
    }
    if (result.kind !== "issued") return result;
    try {
      await afterCommit?.();
    } catch (error) {
      const revoked = await revokeCodeCredentials(db, result, key.expectedIssuer).catch(() => null);
      const compensation: Compensation = {
        status: !revoked ? "unknown" : revoked.tokenRevoked ? "removed" : "missing",
      };
      if (result.issuedRefreshFamilyId) {
        compensation.familyStatus = !revoked ? "unknown" : revoked.familyRevoked ? "revoked" : "family_revoked";
      }
      return { kind: "failed", error, compensation } as const;
    }
    return result;
  };
}
export type CodeExchange = ReturnType<typeof createCodeExchange>;
